#!/usr/bin/env node
/**
 * Bounded sustained-load driver for the fixed loopback `/units` target
 * (plain Node built-ins, one process, no arguments, no flags):
 *
 * Offers 1,200 request slots over a fixed 120 s window at 10 requests/s,
 * with at most four requests in flight, a five-second deadline per admitted
 * request covering dispatch through body end, and no retries. Response
 * bodies stream and count bytes, never buffering payloads; every 200 body
 * must be real dataset work: json, non-empty, and one shared size.
 *
 * A late scheduler wake folds skipped slots into `late` misses instead of
 * releasing a catch-up burst: a burst would measure the wake, not the
 * server. A slot offered while four requests are unsettled is a `blocked`
 * miss and is never re-offered. In-flight requests drain under their own
 * deadlines after the last slot; a single hard cap at 130 s from the start
 * destroys anything still outstanding so the process can never hang.
 *
 * Output contract: every stdout line starts with "load-driver " and every
 * data-derived value is JSON-quoted with bidirectional and invisible
 * Unicode escaped and the legacy `##[` workflow-command marker neutralized;
 * lines cap at 2000 characters. Only fixed vocabulary, validated integers,
 * a validated error code and a validated request id ever reach the output.
 * Failed requests are appended, best effort, as schema-1 records to the
 * NDJSON spool named by `COMPOSE_E2E_HELPER_FAILURES`; a spool failure
 * never changes the verdict. A `load-result.json` verdict record is
 * written beside the spool when it is configured.
 *
 * Verdict: PASS only when every offered slot is admitted and every admitted
 * request completes cleanly. Otherwise FAIL with the first failing
 * condition in fixed order. Exit 0 on PASS, 1 on FAIL, 2 on usage error.
 */

import http from "node:http";
import { performance } from "node:perf_hooks";
import { closeSync, constants as fsConstants, fstatSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PREFIX = "load-driver ";
const MAX_LINE_CHARS = 2000;
const LABEL = "load-driver";
const FAILURE_PRINT_CAP = 20;
const STATUS_DISTINCT_CAP = 20;
const PROGRESS_INTERVAL_MS = 10000;
const SPOOL_ENV = "COMPOSE_E2E_HELPER_FAILURES";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,40}$/;
const PLAIN_INTEGER_PATTERN = /^\d{1,9}$/;
const LIMITER_KEYS = ["limit", "remaining", "reset", "retryAfter"];

export const TOTAL_SLOTS = 1200;
export const SLOT_INTERVAL_MS = 100;
export const REQUEST_DEADLINE_MS = 5000;
export const HARD_CAP_MS = 130000;
export const SPOOL_ENV_NAME = SPOOL_ENV;

const TARGET_URL = "http://127.0.0.1:3000/units";
const OFFER_WINDOW_MS = TOTAL_SLOTS * SLOT_INTERVAL_MS;
const MAX_IN_FLIGHT = 4;
const REQUEST_HEADERS = Object.freeze({
  accept: "application/json",
  "accept-encoding": "identity",
});

const TARGET = new URL(TARGET_URL);
const LOCATION = `${TARGET.origin}${TARGET.pathname}`;

// ---------------------------------------------------------------------------
// output contract (mirrors the shared e2e tooling; copied, never imported)
// ---------------------------------------------------------------------------

const UNICODE_FORGEABLE =
  /[\u007f\u0080-\u009f\u061c\u2028\u2029\u200b-\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060-\u2064\u2066\u2067\u2068\u2069\u{e0000}-\u{e007f}\u{feff}]/gu;

const LEGACY_WORKFLOW_COMMAND = "##[";
const NEUTERED_WORKFLOW_COMMAND = "#\\u005b[";

function escapeForgeableCodePoint(ch) {
  const codePoint = ch.codePointAt(0);
  if (codePoint > 0xffff) {
    const high = Math.floor((codePoint - 0x10000) / 0x400) + 0xd800;
    const low = ((codePoint - 0x10000) % 0x400) + 0xdc00;
    return `\\u${high.toString(16).padStart(4, "0")}\\u${low.toString(16).padStart(4, "0")}`;
  }
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

/** JSON-quotes a value; escapes forgeable Unicode and neutralizes the
 * legacy `##[` marker CI runners parse anywhere in a printed line. */
function q(value) {
  return JSON.stringify(String(value))
    .replace(UNICODE_FORGEABLE, escapeForgeableCodePoint)
    .replaceAll(LEGACY_WORKFLOW_COMMAND, NEUTERED_WORKFLOW_COMMAND);
}

const defaultSink = (line) => writeSync(1, `${line}\n`);

function createEmitter(sink) {
  const lines = [];
  return {
    lines,
    emit(...parts) {
      let text = parts.join(" ");
      if (text.length > MAX_LINE_CHARS - PREFIX.length)
        text = text.slice(0, MAX_LINE_CHARS - PREFIX.length);
      const line = PREFIX + text;
      lines.push(line);
      try {
        sink(line);
      } catch {
        // a broken sink must not break the run
      }
    },
  };
}

// ---------------------------------------------------------------------------
// untrusted-value reduction (same validation as the e2e helper)
// ---------------------------------------------------------------------------

function sanitizeRequestId(raw) {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  return typeof candidate === "string" && REQUEST_ID_PATTERN.test(candidate) ? candidate : null;
}

/** Walks the rejection, its cause and aggregate candidates for a plain
 * uppercase OS code; anything else is dropped rather than echoed. */
function safeErrorCode(error) {
  const candidates = [error];
  if (error instanceof Error && "cause" in error) candidates.push(error.cause);
  if (error instanceof AggregateError) candidates.push(...error.errors);
  for (const candidate of candidates) {
    const code = candidate?.code;
    if (typeof code === "string" && ERROR_CODE_PATTERN.test(code)) return code;
  }
  return null;
}

/** A limiter value counts only when the raw header is a plain 1-9 digit
 * integer; anything a proxy or attacker shaped differently is dropped.
 * Recorded only alongside a 429. */
function numericHeader(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && PLAIN_INTEGER_PATTERN.test(value)
    ? Number.parseInt(value, 10)
    : null;
}

function limiterFromHeaders(headers) {
  const fields = {
    limit: numericHeader(headers["x-ratelimit-limit"]),
    remaining: numericHeader(headers["x-ratelimit-remaining"]),
    reset: numericHeader(headers["x-ratelimit-reset"]),
    retryAfter: numericHeader(headers["retry-after"]),
  };
  return LIMITER_KEYS.some((key) => fields[key] !== null) ? fields : null;
}

function nearestRank(sorted, percentile) {
  if (sorted.length === 0) return 0;
  const rank = Math.min(Math.max(Math.ceil((percentile / 100) * sorted.length), 1), sorted.length);
  return sorted[rank - 1];
}

function round2(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// driver
// ---------------------------------------------------------------------------

/**
 * Runs the fixed workload. Injectable seams (`now`, `utcNow`, `setTimeout`,
 * `clearTimeout`, `request`, `sink`) let tests drive a deterministic fake
 * clock and request fixtures; defaults wire the real `http` module,
 * `performance.now`, real timers and stdout. Returns `{ exitCode, lines }`.
 */
export async function runLoadDriver(deps = {}) {
  const now = deps.now ?? (() => performance.now());
  const utcNow = deps.utcNow ?? (() => new Date().toISOString());
  const setTimeoutFn = deps.setTimeout ?? ((fn, delay) => globalThis.setTimeout(fn, delay));
  const clearTimeoutFn = deps.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const requestFn = deps.request ?? http.request;
  const sink = deps.sink ?? defaultSink;
  const argv = deps.argv ?? process.argv.slice(2);
  const { lines, emit } = createEmitter(sink);

  if (argv.length > 0) {
    emit("usage-error");
    return { exitCode: 2, lines };
  }

  const spoolPath =
    typeof process.env[SPOOL_ENV] === "string" && process.env[SPOOL_ENV] !== ""
      ? process.env[SPOOL_ENV]
      : null;

  const requestBase = {
    method: "GET",
    hostname: TARGET.hostname,
    port: Number.parseInt(TARGET.port, 10),
    path: `${TARGET.pathname}${TARGET.search}`,
    headers: { ...REQUEST_HEADERS },
    agent: new http.Agent({ keepAlive: true, maxSockets: MAX_IN_FLIGHT }),
  };

  const state = {
    offered: 0,
    admitted: 0,
    completed: 0,
    blocked: 0,
    late: 0,
    nonOk: 0,
    transportFailures: 0,
    bodyTransferFailures: 0,
    bodyMismatches: 0,
    deadlines: 0,
    inFlight: 0,
    maxInFlight: 0,
    maxSlotLagMs: 0,
    totalBytes: 0,
    lastSettleAt: 0,
    latencies: [],
    failures: [],
    statusCounts: new Map(),
  };
  const unsettled = new Set();
  let settleNotify = deferred();
  let referenceBytes = null;

  function settle(entry, outcome) {
    // the deadline owns the classification even when the body's end callback
    // wins the race against the overdue timer: finishing past 5 s is a
    // deadline, never clean work
    if (outcome.kind === "ok" && now() - entry.dispatchedAt >= REQUEST_DEADLINE_MS) {
      outcome = {
        kind: "deadline",
        headers: true,
        status: 200,
        requestId: entry.head?.requestId ?? null,
        limiter: null,
      };
    }
    // the first clean body fixes the size every later body must match
    if (outcome.kind === "ok" && referenceBytes === null) referenceBytes = outcome.bytes;
    state.inFlight -= 1;
    state.lastSettleAt = now();
    unsettled.delete(entry);
    clearTimeoutFn(entry.deadlineId);
    if (outcome.kind === "ok") {
      state.completed += 1;
      state.totalBytes += outcome.bytes;
      state.latencies.push(state.lastSettleAt - entry.dispatchedAt);
    } else {
      state.failures.push({ slot: entry.slot, ...outcome });
      if (outcome.kind === "http") {
        state.nonOk += 1;
        state.statusCounts.set(outcome.status, (state.statusCounts.get(outcome.status) ?? 0) + 1);
      } else if (outcome.kind === "connection") {
        state.transportFailures += 1;
      } else if (outcome.kind === "body-transfer") {
        state.bodyTransferFailures += 1;
      } else if (outcome.kind === "body-mismatch") {
        state.bodyMismatches += 1;
      } else {
        state.deadlines += 1;
      }
      writeSpoolQuiet(outcome);
    }
    const notify = settleNotify;
    settleNotify = deferred();
    notify.resolve();
  }

  function spoolRecord(outcome) {
    let klass;
    let status = null;
    let code = null;
    if (outcome.kind === "http") {
      klass = "http";
      status = outcome.status;
    } else if (outcome.kind === "connection") {
      klass = "connection";
      code = outcome.code ?? null;
    } else if (outcome.kind === "body-transfer") {
      klass = "body-transfer";
      status = outcome.status;
      code = outcome.code ?? null;
    } else if (outcome.kind === "body-mismatch") {
      klass = "body-transfer";
      status = outcome.status;
      code = "BODY_MISMATCH";
    } else if (outcome.headers) {
      // a deadline after the head arrived is a body that never finished
      klass = "body-transfer";
      status = outcome.status;
      code = "DEADLINE";
    } else {
      klass = "connection";
      code = "DEADLINE";
    }
    return {
      schema: 1,
      utc: utcNow(),
      label: LABEL,
      class: klass,
      status,
      requestId: outcome.requestId ?? null,
      location: LOCATION,
      code,
      limiter: outcome.limiter ?? null,
    };
  }

  function writeSpoolQuiet(outcome) {
    if (spoolPath === null) return;
    let fd;
    try {
      // O_NOFOLLOW refuses a planted symlink and O_NONBLOCK makes a planted
      // FIFO fail the open instead of hanging the run; best effort only.
      fd = openSync(
        spoolPath,
        fsConstants.O_APPEND |
          fsConstants.O_CREAT |
          fsConstants.O_WRONLY |
          fsConstants.O_NOFOLLOW |
          fsConstants.O_NONBLOCK,
        0o600,
      );
    } catch {
      return;
    }
    try {
      if (fstatSync(fd).isFile()) writeSync(fd, `${JSON.stringify(spoolRecord(outcome))}\n`);
    } catch {
      // an unwritable spool never changes the verdict
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  function dispatch(slot) {
    const dispatchedAt = now();
    const entry = { slot, dispatchedAt, deadlineId: null, head: null };
    let req = null;
    let res = null;
    let settled = false;
    let bytes = 0;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      settle(entry, outcome);
    };
    const deadlineError = new Error("request deadline exceeded");
    const destroyOutstanding = () => {
      try {
        req?.destroy(deadlineError);
      } catch {}
      if (res !== null) {
        try {
          res.destroy(deadlineError);
        } catch {}
      }
    };
    entry.destroyOutstanding = destroyOutstanding;
    // the cap settles through this guarded finisher: the destroy below it
    // emits 'error', and only the guard stops that counting twice
    entry.finishDeadline = () => {
      finish(
        entry.head === null
          ? { kind: "deadline", headers: false, status: null, requestId: null, limiter: null }
          : {
              kind: "deadline",
              headers: true,
              status: entry.head.status,
              requestId: entry.head.requestId,
              limiter: null,
            },
      );
    };

    // the deadline owns its timer rather than a socket timeout: it covers
    // dispatch through body end identically over fixtures and real sockets
    entry.deadlineId = setTimeoutFn(() => {
      entry.finishDeadline();
      destroyOutstanding();
    }, REQUEST_DEADLINE_MS);

    req = requestFn({ ...requestBase }, (response) => {
      if (settled) {
        // a late head after the deadline destroyed the request: destroy the response too
        response.on("error", () => {});
        try {
          response.destroy();
        } catch {}
        return;
      }
      const status = response.statusCode ?? 0;
      const requestId = sanitizeRequestId(response.headers["x-request-id"]);
      entry.head = { status, requestId };
      res = response;
      if (status !== 200) {
        const limiter = status === 429 ? limiterFromHeaders(response.headers) : null;
        // destroy rather than resume: a never-ending error body must not hold the process open
        response.on("error", () => {});
        try {
          response.destroy();
        } catch {}
        finish({ kind: "http", status, requestId, limiter });
        return;
      }
      const rawType = response.headers["content-type"];
      const mediaType = (Array.isArray(rawType) ? rawType[0] : (rawType ?? ""))
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (mediaType !== "application/json") {
        // body contract: the frozen dataset makes every body identical in size,
        // so a same-length garbage body would otherwise pass as work; the gate
        // is decided at the headers, before any body byte is read
        response.on("error", () => {});
        try {
          response.destroy();
        } catch {}
        finish({ kind: "body-mismatch", status, requestId, bytes: 0 });
        return;
      }
      let ended = false;
      response.on("data", (chunk) => {
        bytes += chunk.length;
      });
      response.on("end", () => {
        ended = true;
        if (bytes === 0 || (referenceBytes !== null && bytes !== referenceBytes)) {
          finish({ kind: "body-mismatch", status, requestId, bytes });
          return;
        }
        finish({ kind: "ok", bytes });
      });
      response.on("error", (err) => {
        finish({ kind: "body-transfer", status, requestId, code: safeErrorCode(err) });
      });
      response.on("close", () => {
        if (!ended) finish({ kind: "body-transfer", status, requestId, code: null });
      });
    });
    req.on("error", (err) => {
      if (settled) return;
      // node emits the socket error on the request even after the head
      // arrived: past the head it is a broken transfer, not a refusal
      if (entry.head === null) {
        finish({ kind: "connection", code: safeErrorCode(err) });
        return;
      }
      finish({
        kind: "body-transfer",
        status: entry.head.status,
        requestId: entry.head.requestId,
        code: safeErrorCode(err),
      });
    });

    state.inFlight += 1;
    state.admitted += 1;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;
    unsettled.add(entry);
    // end() comes last so a completion inside it settles against a consistent count
    req.end();
  }

  const start = now();
  const startedUtc = utcNow();
  emit("start");

  // hard backstop: destroys whatever its own deadline somehow missed so the
  // process can never hang; each destroyed request still counts a deadline
  const capId = setTimeoutFn(() => {
    // iterate a copy: settle mutates the pending set
    for (const entry of Array.from(unsettled)) {
      entry.finishDeadline();
      entry.destroyOutstanding();
    }
  }, HARD_CAP_MS);

  const waitUntil = (at) =>
    new Promise((resolve) => {
      const delay = at - now();
      if (delay <= 0) {
        resolve();
        return;
      }
      setTimeoutFn(resolve, delay);
    });

  const emitProgress = () => {
    emit(
      "progress",
      `elapsedSec=${q(String(Math.floor((now() - start) / 1000)))}`,
      `offered=${q(String(state.offered))}`,
      `admitted=${q(String(state.admitted))}`,
      `completed=${q(String(state.completed))}`,
      `inFlight=${q(String(state.inFlight))}`,
      `misses=${q(String(state.blocked + state.late))}`,
      `failures=${q(String(state.failures.length))}`,
    );
  };

  const progressCount = OFFER_WINDOW_MS / PROGRESS_INTERVAL_MS;
  let nextSlot = 0;
  let progressEmitted = 0;
  while (nextSlot < TOTAL_SLOTS || progressEmitted < progressCount) {
    const slotDue = nextSlot < TOTAL_SLOTS ? nextSlot * SLOT_INTERVAL_MS : Number.POSITIVE_INFINITY;
    const progressDue =
      progressEmitted < progressCount
        ? (progressEmitted + 1) * PROGRESS_INTERVAL_MS
        : Number.POSITIVE_INFINITY;
    const target = Math.min(slotDue, progressDue);
    await waitUntil(start + target);
    const elapsed = now() - start;
    // a boundary emits when elapsed crosses it; the target term covers frozen clocks
    while (
      progressEmitted < progressCount &&
      (elapsed >= (progressEmitted + 1) * PROGRESS_INTERVAL_MS ||
        target === (progressEmitted + 1) * PROGRESS_INTERVAL_MS)
    ) {
      progressEmitted += 1;
      emitProgress();
    }
    if (nextSlot >= TOTAL_SLOTS) continue;
    const rawK = Math.floor(elapsed / SLOT_INTERVAL_MS);
    if (rawK >= TOTAL_SLOTS) {
      // the offer window has closed: everything remaining is a late miss,
      // never a late dispatch
      state.late += TOTAL_SLOTS - nextSlot;
      nextSlot = TOTAL_SLOTS;
      continue;
    }
    // one wake offers at most one slot; skipped slots are `late` misses, never
    // deferred dispatches, so a slow wake can never release a burst. floor can
    // trail nextSlot only on a frozen clock; the lower clamp decides each slot
    // exactly once, and the guard above already closed the window.
    const k = Math.max(rawK, nextSlot);
    for (let i = nextSlot; i < k; i += 1) state.late += 1;
    // offered counts only gate-presented slots: late slots are never offered
    state.maxSlotLagMs = Math.max(state.maxSlotLagMs, elapsed - k * SLOT_INTERVAL_MS);
    if (state.inFlight < MAX_IN_FLIGHT) dispatch(k);
    else state.blocked += 1;
    state.offered += 1;
    nextSlot = k + 1;
  }

  // each unsettled request is bounded by its own deadline (or the cap), so the drain ends
  while (state.inFlight > 0) {
    await settleNotify.promise;
  }
  clearTimeoutFn(capId);
  try {
    requestBase.agent.destroy();
  } catch {}

  for (const failure of state.failures.slice(0, FAILURE_PRINT_CAP)) {
    const parts = ["failure", `slot=${q(String(failure.slot))}`, `class=${q(failure.kind)}`];
    if (typeof failure.status === "number") parts.push(`status=${q(String(failure.status))}`);
    if (typeof failure.requestId === "string") parts.push(`requestId=${q(failure.requestId)}`);
    if (failure.kind === "body-mismatch") parts.push(`bytes=${q(String(failure.bytes ?? 0))}`);
    if (failure.kind === "connection") parts.push(`code=${q(failure.code ?? "UNKNOWN")}`);
    else if (typeof failure.code === "string") parts.push(`code=${q(failure.code)}`);
    emit(...parts);
  }
  const omitted = state.failures.length - Math.min(state.failures.length, FAILURE_PRINT_CAP);
  if (omitted > 0) emit("failure-omitted", `count=${q(String(omitted))}`);

  const statuses = [...state.statusCounts.keys()].sort((a, b) => a - b);
  for (const status of statuses.slice(0, STATUS_DISTINCT_CAP)) {
    emit(
      "status-count",
      `status=${q(String(status))}`,
      `count=${q(String(state.statusCounts.get(status)))}`,
    );
  }
  const overflowCount = statuses
    .slice(STATUS_DISTINCT_CAP)
    .reduce((sum, status) => sum + state.statusCounts.get(status), 0);
  if (overflowCount > 0)
    emit("status-count", `status=${q("overflow")}`, `count=${q(String(overflowCount))}`);

  const sorted = [...state.latencies].sort((a, b) => a - b);
  // a zero-elapsed or zero-completion measurement reads as a number, so the
  // not-applicable fields print `none` instead of a fabricated 0
  const hasCompletions = sorted.length > 0;
  const elapsedSeconds = state.lastSettleAt > start ? (state.lastSettleAt - start) / 1000 : 0;
  emit(
    "summary",
    `offered=${q(String(state.offered))}`,
    `admitted=${q(String(state.admitted))}`,
    `completed=${q(String(state.completed))}`,
    `misses=${q(String(state.blocked + state.late))}`,
    `blocked=${q(String(state.blocked))}`,
    `late=${q(String(state.late))}`,
    `nonOk=${q(String(state.nonOk))}`,
    `transportFailures=${q(String(state.transportFailures))}`,
    `bodyTransferFailures=${q(String(state.bodyTransferFailures))}`,
    `bodyMismatches=${q(String(state.bodyMismatches))}`,
    `deadlines=${q(String(state.deadlines))}`,
    `maxInFlight=${q(String(state.maxInFlight))}`,
    `maxSlotLagMs=${q(String(Math.round(state.maxSlotLagMs)))}`,
    `totalBytes=${q(String(state.totalBytes))}`,
    `completedPerSecWindow=${q(String(round2(state.completed / (OFFER_WINDOW_MS / 1000))))}`,
    `completedPerSecElapsed=${q(elapsedSeconds > 0 ? String(round2(state.completed / elapsedSeconds)) : "none")}`,
    `latencyP50Ms=${q(hasCompletions ? String(Math.round(nearestRank(sorted, 50))) : "none")}`,
    `latencyP95Ms=${q(hasCompletions ? String(Math.round(nearestRank(sorted, 95))) : "none")}`,
    `latencyMaxMs=${q(hasCompletions ? String(Math.round(sorted[sorted.length - 1])) : "none")}`,
  );

  const reason =
    state.blocked + state.late > 0
      ? "missed-slots"
      : state.deadlines > 0
        ? "deadlines"
        : state.nonOk > 0
          ? "non-ok"
          : state.transportFailures > 0
            ? "transport-failures"
            : state.bodyTransferFailures > 0
              ? "body-transfer-failures"
              : state.bodyMismatches > 0
                ? "body-mismatch"
                : state.completed < TOTAL_SLOTS
                  ? "incomplete-workload"
                  : null;
  if (reason === null) emit("verdict PASS");
  else emit("verdict", `FAIL reason=${q(reason)}`);
  writeResultQuiet(reason);
  return { exitCode: reason === null ? 0 : 1, lines };

  function writeResultQuiet(reason) {
    if (spoolPath === null) return;
    // the finalizer joins helper failures with this record, so the counters
    // must be the same integers the summary printed
    const record = {
      schema: 1,
      verdict: reason === null ? "PASS" : "FAIL",
      startedUtc,
      offered: state.offered,
      admitted: state.admitted,
      completed: state.completed,
      misses: state.blocked + state.late,
      blocked: state.blocked,
      late: state.late,
      nonOk: state.nonOk,
      transportFailures: state.transportFailures,
      bodyTransferFailures: state.bodyTransferFailures,
      bodyMismatches: state.bodyMismatches,
      deadlines: state.deadlines,
    };
    let fd;
    try {
      fd = openSync(
        path.join(path.dirname(spoolPath), "load-result.json"),
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_TRUNC |
          fsConstants.O_NOFOLLOW |
          fsConstants.O_NONBLOCK,
        0o600,
      );
    } catch {
      return;
    }
    try {
      if (fstatSync(fd).isFile()) writeSync(fd, `${JSON.stringify(record)}\n`);
    } catch {
      // a result-file failure never changes the verdict or the exit
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

async function main() {
  const { exitCode } = await runLoadDriver({});
  process.exitCode = exitCode;
}

const invokedDirectly = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (invokedDirectly) {
  main().catch(() => {
    try {
      writeSync(1, `${PREFIX}internal-error\n`);
    } catch {}
    // exit hard: an armed cap timer must not keep the process alive
    process.exit(1);
  });
}
