#!/usr/bin/env node
/**
 * Shared CI finalizer for the Compose e2e jobs (plain Node, built-ins only,
 * one process per phase call):
 *
 * - setup:     record the observation start and job identity, resolve the
 *              Compose project, and start the detached event spooler (a
 *              second copy of this script in the `capture` phase) that
 *              streams the project/service-scoped `docker events` feed into
 *              the record directory. The spooler carries its own hard expiry
 *              and a stop-file handshake so it can never run unbounded.
 * - up:        mark the boot attempt with a UTC timestamp, run
 *              `docker compose up -d --wait` with inherited stdio, record
 *              the child's exit code and propagate it.
 * - checkpoint: identify the running API container and record and print the
 *              boot checkpoint (id, image id, restart count, OOM flag,
 *              state, health).
 * - capture:   the spooler body. Pipes `docker events` stdout through a byte
 *              counter into events.ndjson, stops writing at 8 MiB and drops
 *              an overflow marker, exits at its `--until` expiry, and polls
 *              for the stop file, killing its child and recording the final
 *              status (`started | stopped | expired | overflow | failed`).
 * - workload:  runs one e2e suite under a recorded UTC window: everything
 *              after `--` is the child argv, run verbatim with inherited
 *              stdio and no deadline; window marks record and print before
 *              the spawn and after the child returns (exit code or signal),
 *              nonzero exits propagate unchanged, and the child's one added
 *              env var, `COMPOSE_E2E_HELPER_FAILURES`, names the job-local
 *              spool the helpers write per failed fetch. A missing or
 *              unwritable record never masks the workload's exit.
 *              `--deadline-ms` bounds the child (a kill records
 *              `timeout: true`, exit -1); `--sample-every-ms` samples
 *              memory start-to-start.
 * - memory:    take one bounded `docker stats --no-stream` memory sample of
 *              the recorded boot container (`--at readiness|drain`), append
 *              it to the memory spool and print it; a failed sample is
 *              recorded with ok=false (an unpersisted one fails the step)
 *              so finalize fails closed on the missing phase
 * - finalize:  meant for an `if: always()` step. Streams collected evidence
 *              (final compose ps, per-container inspect facts, lifecycle
 *              events, API request logs) to stdout line by line as it is
 *              produced, computes the fail-closed stability verdict
 *              (PASS / UNSTABLE / INCONCLUSIVE / NOT_ATTEMPTED), and tears
 *              the Compose stack down last in a finally block, reporting
 *              cleanup separately from the verdict. Finalize also proves
 *              the request-rate budget over the full API request window:
 *              every collected log line counts (not a display sample),
 *              classified and joined with the helper-failure spool by
 *              request id, each recorded window checked for observable
 *              traffic, everything printed before a budget-verdict line —
 *              missing, truncated or unparsable sources fail closed.
 *
 * Modes for finalize: "matrix" (default) runs the real finalize path with
 * the budget gate enforced; "default-budget" runs the same evidence with a
 * deliberately reduced request budget for diagnosis — every count and
 * correlation is still printed, but rejections never change the exit and a
 * diagnostic run never counts as acceptance; "sustained-load" adds the
 * result, memory and load verdicts; "finalizer-self-test" runs a
 * built-in fixture with fixed restart evidence and never touches Docker.
 * Unknown modes are rejected without echoing the value.
 *
 * Output contract: every stdout line starts with "compose-finalizer " and is
 * streamed the moment it is produced through the sink. Every data-derived
 * value is JSON-quoted (`key="value"` via JSON.stringify, with bidirectional
 * and invisible Unicode characters escaped) so spaces inside a value cannot
 * forge tokens; lines cap at 2000 characters, lists are bounded, and raw
 * environment values, headers, bodies, credentials and exceptions never
 * reach the output — only fixed codes plus OS error codes.
 */

import { spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PREFIX = "compose-finalizer ";
const MAX_LINE_CHARS = 2000;
const RECORD_VERSION = 1;
const RECORD_FILE = "observation.json";
const EVENTS_FILE = "events.ndjson";
const EVENTS_OVERFLOW_FILE = `${EVENTS_FILE}.overflow`;
const CAPTURE_STATUS_FILE = "capture-status.json";
const CAPTURE_STOP_FILE = "stop";
const CAPTURE_STOP_POLL_MS = 500;
const CAPTURE_STATUSES = new Set(["started", "stopped", "expired", "overflow", "failed"]);
const DEFAULT_SERVICE = "api";
const CAPTURE_EXPIRY_MS = 80 * 60 * 1000;
const CAPTURE_STOP_DRAIN_MS = 5000;
const EVIDENCE_DEADLINE_MS = 75000;
const EVIDENCE_MIN_REMAIN_MS = 1000;
const CLEANUP_BUDGET_MS = 45000;
const LOG_CAP_BYTES = 32 * 1024 * 1024;
const EVENTS_FILE_CAP_BYTES = 8 * 1024 * 1024;
const RECORD_FILE_CAP_BYTES = 1024 * 1024;
const HELPER_FAILURES_FILE = "helper-failures.ndjson";
const HELPER_FAILURES_CAP_BYTES = 1024 * 1024;
const HELPER_FAILURES_ENV = "COMPOSE_E2E_HELPER_FAILURES";
const MEMORY_SPOOL_FILE = "memory.ndjson";
const MEMORY_OVERFLOW_FILE = `${MEMORY_SPOOL_FILE}.overflow`;
const MEMORY_WRITE_FAILED_FILE = `${MEMORY_SPOOL_FILE}.write-failed`;
const MEMORY_SPOOL_CAP_BYTES = 256 * 1024;
const MEMORY_STATS_DEADLINE_MS = 15000;
const MEMORY_STATS_MAX_BYTES = 64 * 1024;
const MEMORY_PRINT_CAP = 200;
const MEMORY_AT_PHASES = ["readiness", "during-load", "drain"];
// docker stats prints at most one sample per second; slower is a mistyped flag
const MEMORY_SAMPLE_EVERY_MIN_MS = 1000;
const MEMORY_SAMPLE_EVERY_MAX_MS = 60000;
// the probe plus sampler are bounded to three minutes total
const MEMORY_SAMPLING_TOTAL_CAP_MS = 180000;
// a tick with less budget than this left is skipped outright
const MEMORY_SAMPLE_MIN_REMAIN_MS = 1000;
// the runner's kill/reap fallback is reserved inside the sampling budget
const MEMORY_KILL_REAP_RESERVE_MS = 2000;
// a hung child dies by the wrapper instead of the job timeout
const WORKLOAD_DEADLINE_MIN_MS = 1000;
const WORKLOAD_DEADLINE_MAX_MS = 900000;
// the sustained driver's completion record; finalize proves the workload from it
const LOAD_RESULT_FILE = "load-result.json";
const LOAD_RESULT_CAP_BYTES = 4 * 1024;
const LOAD_RESULT_COUNTERS = [
  "offered",
  "admitted",
  "completed",
  "misses",
  "blocked",
  "late",
  "nonOk",
  "transportFailures",
  "bodyTransferFailures",
  "bodyMismatches",
  "deadlines",
];
const LOAD_RESULT_OFFERED = 1200;
// Go's units.BytesSize suffix set (base 1024); docker stats never prints
// decimal SI units
const MEMORY_SIZE_MULTIPLIERS = {
  B: 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
  PiB: 1024 ** 5,
  EiB: 1024 ** 6,
  ZiB: 1024 ** 7,
  YiB: 1024 ** 8,
};
const MEMORY_SIZE_PATTERN = /^(\d+)(?:\.(\d+))?(B|KiB|MiB|GiB|TiB|PiB|EiB|ZiB|YiB)$/;
const MEMUSAGE_PATTERN = new RegExp(
  `^(\\d+(?:\\.\\d+)?(?:${Object.keys(MEMORY_SIZE_MULTIPLIERS).join("|")})) \\/ (\\d+(?:\\.\\d+)?(?:${Object.keys(MEMORY_SIZE_MULTIPLIERS).join("|")}))$`,
);
// spool codes are the sampler's fixed vocabulary plus OS error codes —
// never free text from a hostile spool
const MEMORY_CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const WINDOW_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const EXPECTED_WINDOWS = ["bdd", "spec"];
// the sustained mode proves one load window instead of the two suite windows
const SUSTAINED_WINDOWS = ["load"];
const BUDGET_SAMPLE_CAP = 20;
const HELPER_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,40}$/;
const BUDGET_PROBLEMS = {
  INCOMPLETE_LOGS: "incomplete-logs",
  MALFORMED_RECORDS: "malformed-records",
  WINDOW_GAP: "window-gap",
  WINDOW_INVALID: "window-invalid",
  WINDOW_DUPLICATE: "window-duplicate",
  WINDOW_INTERRUPTED: "window-interrupted",
  WINDOW_SKIPPED: "window-skipped-after-failure",
  NO_TRAFFIC: "no-traffic",
  SERVER_429: "server-429-completions",
  SERVER_REJECTIONS: "server-rejections",
  HELPER_429: "helper-429",
  HELPER_INCOMPLETE: "helper-failures-incomplete",
  HELPER_INVALID: "helper-lines-invalid",
};
const HELPER_CLASSES = ["http", "connection", "body-transfer"];
const JOB_KEY_PATTERN = /^[A-Za-z0-9-]{0,64}$/;
const REQ_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
// a serialized err.code counts as the rate-limited rejection variant only
// when it matches this plain lowercase-word shape
const RATE_LIMITED_CODE_PATTERN = /^[a-z-]{1,40}$/;
const RATE_LIMITED_CODE = "rate-limited";
// histogram cardinality cap: past this many ORDINARY distinct keys every
// further value counts into the fixed overflow key, so a hostile or broken
// log cannot grow the maps unbounded — the map never holds more than 1000
// entries including `overflow` itself
const HISTOGRAM_KEY_CAP = 999;
const HISTOGRAM_OVERFLOW_KEY = "overflow";
const FULL_ID_PATTERN = /^[0-9a-f]{64}$/;
const SERVICE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const LIFECYCLE_ACTIONS = new Set(["oom", "die", "start", "restart", "health_status"]);
// Docker emits health transitions with a status suffix after the bare action
// ("health_status: healthy"), so any string starting with the prefix counts.
const isLifecycleAction = (action) =>
  typeof action === "string" &&
  (LIFECYCLE_ACTIONS.has(action) || action.startsWith("health_status"));
const BLOCKING_ACTIONS = new Set(["oom", "die", "start", "restart"]);
const PINO_LEVELS = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };
const SAFE_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "CONNECT",
  "OPTIONS",
  "TRACE",
  "PATCH",
]);
const VERDICTS = {
  PASS: "PASS",
  UNSTABLE: "UNSTABLE",
  INCONCLUSIVE: "INCONCLUSIVE",
  NOT_ATTEMPTED: "NOT_ATTEMPTED",
};
const PHASES = ["setup", "up", "checkpoint", "workload", "memory", "finalize", "capture"];
const COMMON_FLAGS = { "--project": true, "--service": true, "--record": true };
const PHASE_FLAGS = {
  setup: COMMON_FLAGS,
  up: COMMON_FLAGS,
  checkpoint: COMMON_FLAGS,
  workload: { ...COMMON_FLAGS, "--name": true, "--sample-every-ms": true, "--deadline-ms": true },
  memory: { ...COMMON_FLAGS, "--at": true },
  finalize: { ...COMMON_FLAGS, "--mode": true },
  capture: { ...COMMON_FLAGS, "--until": true },
};

/** The budget-path window list for a finalize mode; unknown modes never reach here. */
function expectedWindowsForMode(mode) {
  return mode === "sustained-load" ? SUSTAINED_WINDOWS : EXPECTED_WINDOWS;
}

// ---------------------------------------------------------------------------
// output contract
// ---------------------------------------------------------------------------

const UNICODE_FORGEABLE =
  /[\u007f\u0080-\u009f\u061c\u2028\u2029\u200b-\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060-\u2064\u2066\u2067\u2068\u2069\u{e0000}-\u{e007f}\u{feff}]/gu;

const LEGACY_WORKFLOW_COMMAND = "##[";
const NEUTERED_WORKFLOW_COMMAND = "#\\u005b[";

/**
 * Escapes one forgeable Unicode character as JSON escape text; a
 * supplementary code point escapes as its real surrogate pair
 * (U+E0041 -> \udb40\udc41), never a 5-hex pseudo-escape.
 */
function escapeForgeableCodePoint(ch) {
  const codePoint = ch.codePointAt(0);
  if (codePoint > 0xffff) {
    const high = Math.floor((codePoint - 0x10000) / 0x400) + 0xd800;
    const low = ((codePoint - 0x10000) % 0x400) + 0xdc00;
    return `\\u${high.toString(16).padStart(4, "0")}\\u${low.toString(16).padStart(4, "0")}`;
  }
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

/**
 * JSON-quotes a value so spaces inside it cannot forge extra tokens on the
 * line, and escapes bidirectional/invisible/control Unicode characters JSON
 * leaves bare (U+007F, U+0080..U+009F, U+061C, U+2028, U+2029, U+200B..
 * U+200D, U+200E, U+200F, U+202A..U+202E, U+2060..U+2064, U+2066..U+2069,
 * the Unicode tag range U+E0000..U+E007F, U+FEFF). The legacy `##[`
 * workflow-command marker — parsed by CI runners ANYWHERE in a printed
 * line — is neutralized to literal escape text, so no emitted line holds
 * it; the 2000-character cap trims the tail only, so it can never
 * re-create the marker either.
 */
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
        // a broken sink must not break the phase itself
      }
    },
  };
}

// ---------------------------------------------------------------------------
// injectable infrastructure defaults
// ---------------------------------------------------------------------------

const defaultClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

const defaultNow = () => new Date().toISOString();

function errorCode(err) {
  const code = err?.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(code) ? code : "command-failed";
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

/**
 * The single command runner: argv array, no shell, per-command deadline,
 * byte cap on captured output, stdout and stderr both captured. When a
 * deadline exists the child is spawned in its own process group
 * (`detached`) so a deadline kill reaches the whole tree — the compose
 * plugin runs as a grandchild of the `docker` binary. Returns
 * { code, stdout, stderr, timedOut, overflow, signal } and never throws.
 * `deadlineMs: null` runs without a deadline (the CI job timeout bounds it
 * instead) and stays in the caller's process group — `compose up` inherits
 * stdio there, so a detached group would detach it from the job's signal
 * handling for no benefit. `opts.env` adds variables on top of the
 * inherited environment; `opts.forwardSignals` re-sends SIGINT/SIGTERM to
 * the child when the runner process itself receives them (a CI signal
 * reaches the shared process group anyway; this covers a signal aimed only
 * at this process) and the close event still records the end state.
 */
export function defaultRunner(args, opts = {}) {
  const deadlineMs =
    opts.deadlineMs === null ? null : Number.isInteger(opts.deadlineMs) ? opts.deadlineMs : 15000;
  const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : 1024 * 1024;
  const inheritStdio = opts.inheritStdio === true;
  const childEnv = opts.env === undefined ? undefined : { ...process.env, ...opts.env };
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(args[0], args.slice(1), {
        shell: false,
        detached: deadlineMs !== null,
        stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
        ...(childEnv === undefined ? {} : { env: childEnv }),
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
        signal: null,
        errorCode: errorCode(err),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    let spawnErrorCode;
    let timer = null;
    let fallbackTimer = null;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      // the forwarders are per-child: remove them here so no signal
      // listener lingers on the runner process after the child closes
      if (opts.forwardSignals === true) {
        process.off("SIGINT", forwardSignal);
        process.off("SIGTERM", forwardSignal);
      }
      resolve(value);
    };
    const forwardSignal = (signal) => {
      try {
        child.kill(signal);
      } catch {}
    };
    if (opts.forwardSignals === true) {
      process.once("SIGINT", forwardSignal);
      process.once("SIGTERM", forwardSignal);
    }
    if (deadlineMs !== null) {
      timer = defaultClock.setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        child.stdout?.destroy();
        child.stderr?.destroy();
        // a surviving grandchild may hold the stdio pipes open after the
        // parent died; never let that hold the result hostage
        fallbackTimer = defaultClock.setTimeout(
          () =>
            settle({
              code: -1,
              stdout,
              stderr,
              timedOut: true,
              overflow,
              signal: null,
              ...(spawnErrorCode ? { errorCode: spawnErrorCode } : {}),
            }),
          2000,
        );
      }, deadlineMs);
    }
    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= maxBytes) stdout += chunk;
      else overflow = true;
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBytes) stderr += chunk;
      else overflow = true;
    });
    child.on("error", (err) => {
      spawnErrorCode = errorCode(err);
    });
    child.on("close", (code, signal) => {
      if (timer !== null) defaultClock.clearTimeout(timer);
      if (fallbackTimer !== null) defaultClock.clearTimeout(fallbackTimer);
      settle({
        code: typeof code === "number" ? code : -1,
        stdout,
        stderr,
        timedOut,
        overflow,
        signal: typeof signal === "string" ? signal : null,
        ...(spawnErrorCode ? { errorCode: spawnErrorCode } : {}),
      });
    });
  });
}

const SCRIPT_BASENAME = path.basename(fileURLToPath(import.meta.url));

/**
 * The recorded spooler pid may only be signaled when the process is really
 * this script in the capture phase: argv (split on NUL, the /proc cmdline
 * shape) must carry this script's exact basename as the whole basename of
 * argv[1] and the phase "capture" as argv[2].
 */
export function cmdlineArgvMatches(argv) {
  if (!Array.isArray(argv)) return false;
  const scriptArg = argv[1];
  if (typeof scriptArg !== "string" || path.basename(scriptArg) !== SCRIPT_BASENAME) return false;
  return argv[2] === "capture";
}

function defaultCmdlineMatches(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return cmdlineArgvMatches(raw.split("\0"));
  } catch {
    return false;
  }
}

/**
 * Capture lifecycle manager. `start` launches the detached spooler (a second
 * copy of this script running the `capture` phase) and confirms it stayed up
 * briefly. `stop` performs the cooperative handshake — write the stop file
 * and give the spooler its drain window — and only signals the recorded PID
 * when /proc confirms the process really is this script's spooler (skipped
 * on non-Linux, where /proc is absent, so an unverified PID is never
 * signaled).
 */
export const defaultCapture = {
  async start(argv) {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        stdio: "ignore",
        detached: true,
        shell: false,
      });
    } catch (err) {
      return { ok: false, errorCode: errorCode(err) };
    }
    child.unref();
    const outcome = await new Promise((resolve) => {
      const timer = defaultClock.setTimeout(() => resolve({ ok: true, pid: child.pid }), 1500);
      child.once("error", (err) => {
        defaultClock.clearTimeout(timer);
        resolve({ ok: false, errorCode: errorCode(err) });
      });
      child.once("exit", (code) => {
        defaultClock.clearTimeout(timer);
        resolve({ ok: false, errorCode: `early-exit-${code}` });
      });
    });
    return outcome;
  },
  async stop(pid, hook = {}) {
    const boundMs = Number.isInteger(hook.boundMs) ? hook.boundMs : CAPTURE_STOP_DRAIN_MS;
    const recordDir = typeof hook.recordDir === "string" && hook.recordDir ? hook.recordDir : null;
    const cmdlineMatches =
      typeof hook.cmdlineMatches === "function" ? hook.cmdlineMatches : defaultCmdlineMatches;
    if (!Number.isInteger(pid) || !recordDir) return { ok: false, wasRunning: false };
    if (!pidAlive(pid)) return { ok: true, wasRunning: false };
    let wasRunning = true;
    try {
      writeFileSync(path.join(recordDir, CAPTURE_STOP_FILE), "", { mode: 0o600 });
    } catch (err) {
      return { ok: false, wasRunning, errorCode: errorCode(err) };
    }
    const deadline = Date.now() + boundMs;
    while (Date.now() < deadline) {
      if (!pidAlive(pid)) return { ok: true, wasRunning };
      await new Promise((resolve) => defaultClock.setTimeout(resolve, 100));
    }
    if (!pidAlive(pid)) return { ok: true, wasRunning };
    if (cmdlineMatches(pid) !== true) return { ok: false, wasRunning, errorCode: "unverified-pid" };
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
    const termDeadline = Date.now() + 1000;
    while (Date.now() < termDeadline) {
      if (!pidAlive(pid)) return { ok: true, wasRunning };
      await new Promise((resolve) => defaultClock.setTimeout(resolve, 100));
    }
    return { ok: false, wasRunning };
  },
};

// ---------------------------------------------------------------------------
// record file helpers
// ---------------------------------------------------------------------------

function recordPaths(recordDir) {
  return { record: path.join(recordDir, RECORD_FILE), events: path.join(recordDir, EVENTS_FILE) };
}

/**
 * Opens a record-dir path without following a final-component symlink
 * (O_NOFOLLOW) and classifies what the opened fd points at: "absent" (ENOENT),
 * "irregular" (a symlink, FIFO or anything non-regular, or any other open or
 * fstat failure), or "regular" with the fd handed back — the caller owns and
 * closes it. O_NONBLOCK keeps the open itself from ever hanging on a FIFO
 * (a no-op for regular files); the fstat that follows runs on the fd itself,
 * not the path, so the classification describes the exact inode a subsequent
 * read would see: no check-then-read window for a path swap in between.
 */
function openRecordDirFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    return { state: err?.code === "ENOENT" ? "absent" : "irregular", fd: null };
  }
  try {
    if (!fstatSync(fd).isFile()) {
      try {
        closeSync(fd);
      } catch {}
      return { state: "irregular", fd: null };
    }
    return { state: "regular", fd };
  } catch {
    try {
      closeSync(fd);
    } catch {}
    return { state: "irregular", fd: null };
  }
}

/**
 * Reads a record-dir file whole through a no-symlink-follow, regular-file
 * fd: { state: "absent" | "irregular" | "unreadable" | "ok", text }. Nothing
 * is read unless the fd itself proved regular, and a cap overshoot is
 * "unreadable" rather than an unbounded read.
 */
function readRecordDirFile(filePath, { maxBytes = null } = {}) {
  const opened = openRecordDirFile(filePath);
  if (opened.state !== "regular") return { state: opened.state, text: null };
  const fd = opened.fd;
  try {
    if (maxBytes !== null && fstatSync(fd).size > maxBytes) {
      return { state: "unreadable", text: null };
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (maxBytes !== null && total > maxBytes) return { state: "unreadable", text: null };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { state: "ok", text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { state: "unreadable", text: null };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

function readRecord(recordDir) {
  const file = readRecordDirFile(recordPaths(recordDir).record, {
    maxBytes: RECORD_FILE_CAP_BYTES,
  });
  if (file.state !== "ok") return null;
  return parseJsonObject(file.text ?? "");
}

function writeRecord(recordDir, record) {
  mkdirSync(recordDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(recordDir, `.${RECORD_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, recordPaths(recordDir).record);
}

function writeRecordQuiet(recordDir, record) {
  try {
    writeRecord(recordDir, record);
    return true;
  } catch {
    return false;
  }
}

function readCaptureStatus(recordDir) {
  const file = readRecordDirFile(path.join(recordDir, CAPTURE_STATUS_FILE), {
    maxBytes: RECORD_FILE_CAP_BYTES,
  });
  if (file.state !== "ok") return null;
  const parsed = parseJsonObject(file.text ?? "");
  return parsed && CAPTURE_STATUSES.has(parsed.status) ? parsed.status : null;
}

/**
 * Record-dir hygiene: "regular" only when an open that refuses to follow a
 * final-component symlink (O_NOFOLLOW) yields an fd whose fstat shows a
 * regular file, "irregular" for a symlink, FIFO or anything else, "absent"
 * when the path does not exist. The check holds the fd itself, so nothing
 * can swap the path between this check and a read of the same open, and the
 * fd is closed before returning so repeated checks never leak descriptors.
 * Callers must not read an irregular file.
 */
export function recordFileKind(recordDir, name) {
  const opened = openRecordDirFile(path.join(recordDir, name));
  if (opened.fd !== null) {
    try {
      closeSync(opened.fd);
    } catch {}
  }
  return opened.state;
}

// ---------------------------------------------------------------------------
// small parsing / validation helpers
// ---------------------------------------------------------------------------

function parseJsonLines(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {}
  }
  return rows;
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Whole-document JSON that may legitimately be an array (inspect, ps). */
function parseJsonDocument(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Compose ps prints JSON lines on modern builds and a JSON array (compact or
 * pretty) on some; accept both with the same whole-document fallback inspect
 * uses, and never mistake a whole array document for a single row.
 */
function parseComposeJson(text) {
  const doc = parseJsonDocument(text);
  if (Array.isArray(doc)) {
    return doc.filter((row) => row && typeof row === "object" && !Array.isArray(row));
  }
  const lines = parseJsonLines(text);
  if (lines.length > 0) return lines.filter((row) => !Array.isArray(row));
  if (doc) return [doc];
  return [];
}

function isFullId(value) {
  return typeof value === "string" && FULL_ID_PATTERN.test(value);
}

function isIsoUtc(value) {
  return (
    typeof value === "string" && ISO_UTC_PATTERN.test(value) && Number.isFinite(Date.parse(value))
  );
}

function safeName(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)
    ? value
    : null;
}

function safeJobKey(value) {
  return typeof value === "string" && JOB_KEY_PATTERN.test(value) ? value : "";
}

function parseFlags(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    let name = argv[i];
    if (!name.startsWith("--")) throw new Error("unexpected positional");
    let value;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (!(name in spec)) throw new Error("unknown flag");
    if (spec[name]) {
      if (value === undefined) {
        value = argv[i + 1];
        if (typeof value !== "string" || value.startsWith("--"))
          throw new Error("missing flag value");
        i++;
      }
      out[name] = value;
    } else {
      out[name] = true;
    }
  }
  return out;
}

async function runCommand(ctx, args, opts) {
  try {
    const result = await ctx.runner(args, opts);
    // overflow alone is not command failure: consumers decide whether a
    // capped stream is still analyzable (logs) or lost (ps, replay)
    const ok = Boolean(result) && result.code === 0 && result.timedOut !== true;
    return { ok, result, failCode: ok ? null : failCodeOf(result) };
  } catch (err) {
    return { ok: false, result: null, failCode: errorCode(err) };
  }
}

function failCodeOf(result) {
  if (!result || typeof result !== "object") return "command-failed";
  if (result.timedOut === true) return "timeout";
  if (result.overflow === true) return "overflow";
  return Number.isInteger(result.code) && Math.abs(result.code) < 100000
    ? `exit-${result.code}`
    : "exit-unknown";
}

/** The one cleanup command, shared by the verdict path and the bad-mode exit. */
async function composeDown(ctx) {
  try {
    const down = await runCommand(ctx, ["docker", "compose", "down", "-v", "--remove-orphans"], {
      deadlineMs: CLEANUP_BUDGET_MS,
      maxBytes: 1024 * 1024,
    });
    return { status: down.ok ? "ok" : "failed", detail: down.ok ? "" : down.failCode };
  } catch (err) {
    return { status: "failed", detail: errorCode(err) };
  }
}

// ---------------------------------------------------------------------------
// shared docker helpers
// ---------------------------------------------------------------------------

function filterApiRows(rows, service, project) {
  return rows.filter((row) => {
    if (row.Service !== service) return false;
    if (project && row.Project !== project) return false;
    return true;
  });
}

async function composePs(ctx) {
  const result = await runCommand(
    ctx,
    ["docker", "compose", "ps", "--all", "--no-trunc", "--format", "json"],
    { deadlineMs: 15000, maxBytes: 2 * 1024 * 1024 },
  );
  return result.ok ? parseComposeJson(result.result.stdout) : null;
}

async function inspectContainer(ctx, id, deadlineMs = 10000) {
  const result = await runCommand(ctx, ["docker", "container", "inspect", id], {
    deadlineMs,
    maxBytes: 512 * 1024,
  });
  if (!result.ok) return { inspect: null, failCode: result.failCode };
  // `docker container inspect` prints one pretty-printed JSON document
  // (an array); fall back to JSON-lines shapes for older CLI builds
  const parsed = parseJsonDocument(result.result.stdout);
  const entry = Array.isArray(parsed)
    ? parsed[0]
    : (parsed ?? parseJsonLines(result.result.stdout)[0]);
  return {
    inspect: entry && typeof entry === "object" && !Array.isArray(entry) ? entry : null,
    failCode: entry ? null : "unparsable",
  };
}

function bootFromInspect(inspect) {
  return {
    id: isFullId(inspect.Id) ? inspect.Id : null,
    imageId: typeof inspect.Image === "string" ? inspect.Image : null,
    restartCount: Number.isInteger(inspect.RestartCount) ? inspect.RestartCount : null,
    oomKilled: inspect.State?.OOMKilled === true,
    status: typeof inspect.State?.Status === "string" ? inspect.State.Status : null,
    health: typeof inspect.State?.Health?.Status === "string" ? inspect.State.Health.Status : null,
    startedAt: typeof inspect.State?.StartedAt === "string" ? inspect.State.StartedAt : null,
  };
}

function emitBootCheckpoint(out, boot) {
  if (!boot) return;
  out.emit(
    "boot-checkpoint",
    `id=${q(boot.id ?? "none")}`,
    `imageId=${q(boot.imageId ?? "none")}`,
    `restartCount=${q(String(boot.restartCount ?? "none"))}`,
    `oomKilled=${q(String(boot.oomKilled === true))}`,
    `status=${q(boot.status ?? "none")}`,
    `health=${q(boot.health ?? "none")}`,
    `startedAt=${q(boot.startedAt ?? "none")}`,
  );
}

function emitInspectLine(out, inspect) {
  const state = inspect.State ?? {};
  out.emit(
    "inspect",
    `id=${q(isFullId(inspect.Id) ? inspect.Id : (inspect.Id ?? "none"))}`,
    `imageId=${q(typeof inspect.Image === "string" ? inspect.Image : "none")}`,
    `restartCount=${q(String(Number.isInteger(inspect.RestartCount) ? inspect.RestartCount : "none"))}`,
    `oomKilled=${q(String(state.OOMKilled === true))}`,
    `restarting=${q(String(state.Restarting === true))}`,
    `status=${q(typeof state.Status === "string" ? state.Status : "none")}`,
    `health=${q(typeof state.Health?.Status === "string" ? state.Health.Status : "none")}`,
    `exitCode=${q(String(Number.isInteger(state.ExitCode) ? state.ExitCode : "none"))}`,
    `startedAt=${q(typeof state.StartedAt === "string" ? state.StartedAt : "none")}`,
    `finishedAt=${q(typeof state.FinishedAt === "string" ? state.FinishedAt : "none")}`,
  );
}

// ---------------------------------------------------------------------------
// phases
// ---------------------------------------------------------------------------

export async function runPhase(phase, argv, deps = {}) {
  const sink = typeof deps.sink === "function" ? deps.sink : defaultSink;
  const out = createEmitter(sink);
  if (!PHASES.includes(phase)) {
    out.emit("usage-error", "unknown-phase");
    return { exitCode: 2, lines: out.lines };
  }
  const env = deps.env ?? process.env;
  // the workload phase carries the child argv after `--`: the head is parsed
  // here so --record/--project/--service resolve before dispatch, and the
  // tail is passed verbatim, never flag-parsed
  let flags = {};
  let childArgv = [];
  try {
    if (phase === "workload") {
      const raw = Array.isArray(argv) ? argv : [];
      const separator = raw.indexOf("--");
      if (separator !== -1) {
        flags = parseFlags(raw.slice(0, separator), PHASE_FLAGS.workload);
        childArgv = raw.slice(separator + 1);
      }
    } else {
      flags = parseFlags(Array.isArray(argv) ? argv : [], PHASE_FLAGS[phase]);
    }
  } catch {
    out.emit("usage-error", "unknown-flag");
    return { exitCode: 2, lines: out.lines };
  }
  const recordDir =
    deps.recordDir ??
    (typeof flags["--record"] === "string" && flags["--record"] ? flags["--record"] : null) ??
    path.join(env.RUNNER_TEMP ?? os.tmpdir(), "compose-e2e-finalizer");
  const ctx = {
    out,
    flags,
    env,
    recordDir,
    argv: Array.isArray(argv) ? argv : [],
    childArgv,
    runner: deps.runner ?? defaultRunner,
    clock: deps.clock ?? defaultClock,
    now: deps.now ?? defaultNow,
    // numeric clock for the sampling cadence cap, separate from the ISO `now`
    nowMs: typeof deps.nowMs === "function" ? deps.nowMs : () => Date.now(),
    // the spool write seam; tests inject a short-write fake
    write: typeof deps.write === "function" ? deps.write : defaultSpoolWrite,
    capture: deps.capture ?? defaultCapture,
  };
  if (phase === "setup") return runSetup(ctx);
  if (phase === "up") return runUp(ctx);
  if (phase === "checkpoint") return runCheckpoint(ctx);
  if (phase === "workload") return runWorkload(ctx);
  if (phase === "memory") return runMemory(ctx);
  if (phase === "capture") return runCapture(ctx);
  return runFinalize(ctx);
}

async function runSetup(ctx) {
  const { out, flags, env, recordDir, now, capture } = ctx;
  const service = safeName(flags["--service"]) ?? DEFAULT_SERVICE;

  // a symlink planted at the record path must never redirect setup's
  // writes into a victim directory: replace the link with a real
  // mode-0700 directory before anything is written
  try {
    if (lstatSync(recordDir).isSymbolicLink()) {
      rmSync(recordDir);
      mkdirSync(recordDir, { recursive: true, mode: 0o700 });
    }
  } catch {}

  let project = safeName(flags["--project"]);
  if (!project) {
    const config = await runCommand(ctx, ["docker", "compose", "config", "--format", "json"], {
      deadlineMs: 15000,
      maxBytes: 256 * 1024,
    });
    if (config.ok) project = safeName(parseJsonObject(config.result.stdout ?? "")?.name);
    if (!project) project = safeName(env.COMPOSE_PROJECT_NAME);
  }

  const record = {
    version: RECORD_VERSION,
    observationStartUtc: now(),
    jobKey: {
      runId: safeJobKey(env.GITHUB_RUN_ID),
      runAttempt: safeJobKey(env.GITHUB_RUN_ATTEMPT),
      job: safeJobKey(env.GITHUB_JOB),
    },
    project,
    service,
    captureStatus: project ? "starting" : "failed",
    bootAttempted: false,
    boot: null,
  };

  out.emit("observation-start", `utc=${q(record.observationStartUtc)}`);
  out.emit(
    "job-key",
    `runId=${q(record.jobKey.runId || "none")}`,
    `runAttempt=${q(record.jobKey.runAttempt || "none")}`,
    `job=${q(record.jobKey.job || "none")}`,
  );
  if (project) out.emit("project", `name=${q(project)}`);
  else out.emit("project-unresolved");

  if (!writeRecordQuiet(recordDir, record)) {
    out.emit("record-write-failed", `code=${q("write-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }

  // clear stale capture side files from any earlier attempt: a file planted
  // here before setup (a symlink, say, from a compromised dependency step)
  // must not redirect the later appends. Runs even for an unresolved
  // project — stale evidence must not survive a failed-setup run.
  for (const name of [
    CAPTURE_STOP_FILE,
    CAPTURE_STATUS_FILE,
    EVENTS_OVERFLOW_FILE,
    EVENTS_FILE,
    HELPER_FAILURES_FILE,
    MEMORY_SPOOL_FILE,
    MEMORY_OVERFLOW_FILE,
    MEMORY_WRITE_FAILED_FILE,
    LOAD_RESULT_FILE,
  ]) {
    try {
      rmSync(path.join(recordDir, name));
    } catch (err) {
      // absence is silence; only a file that survives removal is reported
      if (name === LOAD_RESULT_FILE && err?.code !== "ENOENT") {
        out.emit(
          "evidence-error",
          `section=${q("setup")}`,
          `code=${q("stale-result-not-removed")}`,
        );
      }
    }
  }

  if (!project) {
    out.emit("capture", `status=${q("failed")}`, `reason=${q("project-unresolved")}`);
    return { exitCode: 0, lines: out.lines };
  }

  const parsedStart = Date.parse(record.observationStartUtc);
  const startMs = Number.isFinite(parsedStart) ? parsedStart : Date.now();
  const spoolerArgv = [
    process.execPath,
    fileURLToPath(import.meta.url),
    "capture",
    "--record",
    recordDir,
    "--until",
    new Date(startMs + CAPTURE_EXPIRY_MS).toISOString(),
    "--project",
    project,
    "--service",
    service,
  ];
  const started = await capture.start(spoolerArgv);
  if (started?.ok) {
    record.captureStatus = "started";
    record.capturePid = started.pid;
    out.emit("capture", `status=${q("started")}`, `pid=${q(String(started.pid))}`);
  } else {
    record.captureStatus = "failed";
    out.emit("capture", `status=${q("failed")}`, `code=${q(started?.errorCode ?? "start-failed")}`);
  }
  if (!writeRecordQuiet(recordDir, record)) {
    out.emit("record-write-failed", `code=${q("write-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }
  return { exitCode: 0, lines: out.lines };
}

async function runUp(ctx) {
  const { out, recordDir, runner, now } = ctx;
  const record = readRecord(recordDir);
  if (!record) {
    out.emit("record-missing", `phase=${q("up")}`);
    return { exitCode: 1, lines: out.lines };
  }
  record.bootAttempted = true;
  record.bootAttemptUtc = now();
  if (!writeRecordQuiet(recordDir, record)) {
    out.emit("record-write-failed", `code=${q("write-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }
  // streamed before the spawn so the attempt mark is on stdout even if the
  // boot hangs until the job timeout
  out.emit("boot-attempt", `utc=${q(record.bootAttemptUtc)}`);
  const result = await runner(
    ["docker", "compose", "up", "-d", "--wait", "--wait-timeout", "240"],
    {
      deadlineMs: null,
      inheritStdio: true,
    },
  );
  record.bootExitCode = typeof result?.code === "number" ? result.code : -1;
  writeRecordQuiet(recordDir, record); // best effort; never masks the child's exit code
  return { exitCode: record.bootExitCode, lines: out.lines };
}

async function runCheckpoint(ctx) {
  const { out, recordDir } = ctx;
  const record = readRecord(recordDir);
  if (!record) {
    out.emit("record-missing", `phase=${q("checkpoint")}`);
    return { exitCode: 1, lines: out.lines };
  }
  const psRows = await composePs(ctx);
  if (!psRows) {
    out.emit("evidence-error", `section=${q("ps")}`, `code=${q("command-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }
  const apiRows = filterApiRows(psRows, record.service ?? DEFAULT_SERVICE, record.project);
  const target = apiRows.find((row) => row.State === "running") ?? apiRows[0];
  if (!target || !isFullId(target.ID)) {
    out.emit("no-api-container", `rows=${q(String(psRows.length))}`);
    return { exitCode: 1, lines: out.lines };
  }
  const { inspect } = await inspectContainer(ctx, target.ID);
  if (!inspect) {
    out.emit("evidence-error", `section=${q("inspect")}`, `code=${q("command-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }
  const boot = bootFromInspect(inspect);
  record.boot = boot;
  if (!writeRecordQuiet(recordDir, record)) {
    out.emit("record-write-failed", `code=${q("write-failed")}`);
    return { exitCode: 1, lines: out.lines };
  }
  emitBootCheckpoint(out, boot);
  return { exitCode: 0, lines: out.lines };
}

/**
 * The workload wrapper: one e2e suite under a recorded UTC window. An
 * invalid window name never blocks or masks the run (usage error printed,
 * nothing recorded, child still runs with its exit propagated), and the
 * argv after `--` passes verbatim — never flag-parsed or reordered.
 * `--deadline-ms` bounds the child; a deadline kill records `timeout: true`
 * with exit -1. `--sample-every-ms` samples memory on a fixed cadence:
 * samples never overlap, none starts after the child has returned,
 * window-end prints before the sampler drains, and the wrapper returns
 * only after an in-flight sample finishes.
 */
async function runWorkload(ctx) {
  const { out, childArgv, recordDir, runner, now } = ctx;
  if (childArgv.length === 0) {
    out.emit("usage-error", "missing-child");
    return { exitCode: 2, lines: out.lines };
  }
  const name = typeof ctx.flags["--name"] === "string" ? ctx.flags["--name"] : "";
  const nameValid = WINDOW_NAME_PATTERN.test(name);
  if (!nameValid) out.emit("usage-error", "name-invalid");
  const sampleEveryRaw = ctx.flags["--sample-every-ms"];
  let sampleEveryMs = null;
  if (sampleEveryRaw !== undefined) {
    sampleEveryMs = parseSampleEveryMs(sampleEveryRaw);
    if (sampleEveryMs === null) out.emit("usage-error", "sample-every-invalid");
  }
  const deadlineRaw = ctx.flags["--deadline-ms"];
  let childDeadlineMs = null;
  if (deadlineRaw !== undefined) {
    childDeadlineMs = parseDeadlineMs(deadlineRaw);
    if (childDeadlineMs === null) out.emit("usage-error", "deadline-invalid");
  }

  const record = nameValid ? readRecord(recordDir) : null;
  let recordUsable = false;
  if (nameValid) {
    if (!record) out.emit("record-missing", `phase=${q("workload")}`);
    else {
      if (!Array.isArray(record.windows)) record.windows = [];
      recordUsable = writeRecordQuiet(recordDir, record);
      if (!recordUsable) out.emit("record-write-failed", `code=${q("write-failed")}`);
    }
  }

  const startUtc = now();
  let pushedWindow = null;
  if (recordUsable) {
    // keep the object reference: the end marker below must land on THIS
    // run's window, never on an earlier same-named interrupted window the
    // record may still hold
    pushedWindow = { name, startUtc };
    record.windows.push(pushedWindow);
    recordUsable = writeRecordQuiet(recordDir, record);
    if (!recordUsable) out.emit("record-write-failed", `code=${q("write-failed")}`);
  }
  // streamed before the spawn so the window mark is on stdout even if the
  // child hangs until the job timeout
  out.emit("window-start", `name=${q(name)}`, `utc=${q(startUtc)}`);

  let childReturned = false;
  let sampling = null;
  let wakeChild = null;
  // the sampler reports persistence failures here; runWorkload owns the
  // record, so a window-end write can never erase the sampler's evidence
  const samplerState = { persistedFailure: false };
  if (sampleEveryMs !== null) {
    const childSettled = new Promise((resolve) => {
      wakeChild = resolve;
    });
    sampling = sampleDuringLoad(ctx, {
      everyMs: sampleEveryMs,
      windowStartMs: ctx.nowMs(),
      childReturned: () => childReturned,
      childSettled,
      state: samplerState,
      updateRecord: false,
    });
  }

  let result;
  let runnerError = null;
  try {
    result = await runner(childArgv, {
      deadlineMs: childDeadlineMs === null ? null : childDeadlineMs,
      inheritStdio: true,
      env: { [HELPER_FAILURES_ENV]: path.join(recordDir, HELPER_FAILURES_FILE) },
      forwardSignals: true,
    });
  } catch (err) {
    runnerError = err;
  } finally {
    childReturned = true;
    if (wakeChild !== null) wakeChild();
  }
  if (runnerError !== null) {
    // an in-flight sample still finishes before the rejection propagates;
    // no window-end exists on a rejected child run
    if (sampling !== null) await sampling;
    if (record !== null && samplerState.persistedFailure) {
      record.memorySpoolProblem = "write-failed";
      writeRecordQuiet(recordDir, record);
    }
    throw runnerError;
  }
  // timedOut wins: a close arriving after the deadline kill is a timeout
  // even when it exited 0
  const timedOut = result?.timedOut === true;
  const exitCode = timedOut
    ? -1
    : Number.isInteger(result?.code) && Math.abs(result.code) < 100000
      ? result.code
      : -1;
  const signal = typeof result?.signal === "string" ? result.signal : null;
  const endUtc = now();
  if (recordUsable && pushedWindow) {
    pushedWindow.endUtc = endUtc;
    pushedWindow.exitCode = exitCode;
    if (signal !== null) pushedWindow.signal = signal;
    if (timedOut) pushedWindow.timeout = true;
    writeRecordQuiet(recordDir, record); // best effort; never masks the child's exit code
  }
  out.emit(
    "window-end",
    `name=${q(name)}`,
    `utc=${q(endUtc)}`,
    `exit=${q(String(exitCode))}`,
    ...(signal !== null ? [`signal=${q(signal)}`] : []),
    ...(timedOut ? [`timeout=${q("true")}`] : []),
  );
  // the window closes before the sampler drains: an in-flight sample still
  // finishes (bounded by its deadline) but never delays the recorded window
  // end. The sampler's persistence failure then lands on the record in a
  // second write; when that write fails too, a clean child exit becomes
  // exit 1 with record-write-failed — a nonzero exit is never masked.
  if (sampling !== null) await sampling;
  if (record !== null && samplerState.persistedFailure) {
    record.memorySpoolProblem = "write-failed";
    if (writeRecordQuiet(recordDir, record) === false && exitCode === 0) {
      out.emit("record-write-failed", `code=${q("write-failed")}`);
      return { exitCode: 1, lines: out.lines };
    }
  }
  return { exitCode, lines: out.lines };
}

// ---------------------------------------------------------------------------
// capture phase (the detached event spooler body)
// ---------------------------------------------------------------------------

async function runCapture(ctx) {
  const { out, flags, recordDir, clock } = ctx;
  const project = safeName(flags["--project"]);
  const service =
    typeof flags["--service"] === "string" && flags["--service"]
      ? flags["--service"]
      : DEFAULT_SERVICE;
  const untilMs = Date.parse(typeof flags["--until"] === "string" ? flags["--until"] : "");
  if (!project || !Number.isFinite(untilMs)) {
    out.emit("usage-error", "bad-capture-flags");
    return { exitCode: 2, lines: out.lines };
  }
  const statusFile = path.join(recordDir, CAPTURE_STATUS_FILE);
  const eventsFile = recordPaths(recordDir).events;
  const overflowFile = path.join(recordDir, EVENTS_OVERFLOW_FILE);
  const writeStatus = (status) => {
    try {
      mkdirSync(recordDir, { recursive: true, mode: 0o700 });
      writeFileSync(statusFile, `${JSON.stringify({ status })}\n`, { mode: 0o600 });
    } catch {}
  };
  writeStatus("started");

  let fd;
  try {
    fd = openSync(eventsFile, "a");
  } catch (err) {
    writeStatus("failed");
    out.emit("capture", `status=${q("failed")}`, `code=${q(errorCode(err))}`);
    return { exitCode: 1, lines: out.lines };
  }

  const eventArgs = [
    "docker",
    "events",
    "--filter",
    "type=container",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=com.docker.compose.service=${service}`,
    "--until",
    // kept daemon-side as the hard backstop behind the stop-file handshake
    new Date(untilMs).toISOString(),
    "--format",
    "{{json .}}",
  ];
  let child;
  try {
    child = spawn(eventArgs[0], eventArgs.slice(1), {
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    });
  } catch (err) {
    try {
      closeSync(fd);
    } catch {}
    writeStatus("failed");
    out.emit("capture", `status=${q("failed")}`, `code=${q(errorCode(err))}`);
    return { exitCode: 1, lines: out.lines };
  }
  out.emit("capture", `status=${q("started")}`, `pid=${q(String(child.pid))}`);

  let bytes = 0;
  let overflow = false;
  let finished = false;
  const flagOverflow = () => {
    if (overflow) return;
    overflow = true;
    try {
      writeFileSync(overflowFile, "", { mode: 0o600 });
    } catch {}
  };
  child.stdout.on("data", (chunk) => {
    if (overflow || finished) return;
    bytes += chunk.length;
    if (bytes > EVENTS_FILE_CAP_BYTES) {
      flagOverflow();
      return;
    }
    try {
      writeSync(fd, chunk);
    } catch {
      flagOverflow();
    }
  });

  const finish = (status) => {
    if (finished) return;
    finished = true;
    clock.clearTimeout(untilTimer);
    try {
      child.kill("SIGKILL");
    } catch {}
    try {
      closeSync(fd);
    } catch {}
    const finalStatus = overflow ? "overflow" : status;
    writeStatus(finalStatus);
    out.emit("capture-end", `status=${q(finalStatus)}`, `bytes=${q(String(bytes))}`);
  };

  const untilTimer = clock.setTimeout(() => finish("expired"), Math.max(0, untilMs - Date.now()));
  const pollStop = () => {
    clock.setTimeout(() => {
      if (finished) return;
      try {
        readFileSync(path.join(recordDir, CAPTURE_STOP_FILE));
        finish("stopped");
        return;
      } catch {}
      pollStop();
    }, CAPTURE_STOP_POLL_MS);
  };
  pollStop();
  child.once("error", () => finish("failed"));
  child.once("exit", (code) => {
    if (finished) return;
    finish(code === 0 ? "expired" : "failed");
  });
  return { exitCode: 0, lines: out.lines };
}

// ---------------------------------------------------------------------------
// memory sampling
// ---------------------------------------------------------------------------

function parseSampleEveryMs(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= MEMORY_SAMPLE_EVERY_MIN_MS && value <= MEMORY_SAMPLE_EVERY_MAX_MS ? value : null;
}

function parseDeadlineMs(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= WORKLOAD_DEADLINE_MIN_MS && value <= WORKLOAD_DEADLINE_MAX_MS ? value : null;
}

/**
 * The during-load sampler body: start-to-start ticks from the window start;
 * a tick due inside the previous sample is skipped. Persistence failures
 * surface through `state`.
 */
async function sampleDuringLoad(
  ctx,
  { everyMs, windowStartMs, childReturned, childSettled, state, updateRecord = false },
) {
  // tick 0 fires at the window start; later ticks must come due after the
  // previous sample ended
  let lastSampleEndMs = windowStartMs - 1;
  for (let tick = 0; ; tick++) {
    const dueMs = windowStartMs + tick * everyMs;
    if (dueMs <= lastSampleEndMs) continue;
    let cadenceTimer = null;
    const winner = await Promise.race([
      new Promise((resolve) => {
        cadenceTimer = ctx.clock.setTimeout(resolve, Math.max(0, dueMs - ctx.nowMs()));
      }),
      childSettled.then(() => "child"),
    ]);
    if (winner === "child") {
      ctx.clock.clearTimeout(cadenceTimer);
      return;
    }
    if (childReturned()) return;
    const usableMs =
      MEMORY_SAMPLING_TOTAL_CAP_MS - (ctx.nowMs() - windowStartMs) - MEMORY_KILL_REAP_RESERVE_MS;
    if (usableMs < MEMORY_SAMPLE_MIN_REMAIN_MS) return;
    const { persisted } = await takeMemorySample(
      ctx,
      "during-load",
      Math.min(MEMORY_STATS_DEADLINE_MS, usableMs),
      updateRecord,
    );
    if (persisted === false && state) state.persistedFailure = true;
    lastSampleEndMs = ctx.nowMs();
  }
}

/**
 * Converts one docker stats size ("2.352MiB") to integer bytes, rounding
 * half up. Go's %.4g carries at most four significant digits, and any count
 * beyond the safe-integer range (an EiB/YiB-shaped row) is rejected rather
 * than printed in float form.
 */
export function parseDockerSizeBytes(text) {
  const match = MEMORY_SIZE_PATTERN.exec(String(text));
  if (!match) return null;
  const [, intDigits, fracDigits = "", suffix] = match;
  const significant = `${intDigits}${fracDigits}`.replace(/^0+/, "").length || 1;
  if (significant > 4) return null;
  const denominator = 10 ** fracDigits.length;
  const numerator =
    (Number(intDigits) * denominator + Number(fracDigits || "0")) * MEMORY_SIZE_MULTIPLIERS[suffix];
  const bytes = Math.floor(numerator / denominator + 0.5);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/**
 * Parses `docker stats --no-stream --format json` output for one container:
 * exactly one NDJSON row whose short ID is a prefix of at least twelve
 * characters of the requested full id, with the memory field shaped
 * "<usage> / <limit>". Only the validated integers reach the output.
 */
export function parseStatsMemory(stdout, requestedId) {
  const rows = parseJsonLines(String(stdout ?? "")).filter(
    (row) => !Array.isArray(row) && typeof row.ID === "string" && row.ID.length >= 12,
  );
  const matching = rows.filter((row) => requestedId.startsWith(row.ID));
  if (matching.length !== 1) return { ok: false, code: "id-mismatch" };
  const raw =
    typeof matching[0].MemUsage === "string"
      ? matching[0].MemUsage
      : typeof matching[0].MemoryUsage === "string"
        ? matching[0].MemoryUsage
        : null;
  if (raw === null) return { ok: false, code: "unparsable" };
  const match = MEMUSAGE_PATTERN.exec(raw);
  if (!match) return { ok: false, code: "unparsable" };
  const usageBytes = parseDockerSizeBytes(match[1]);
  const limitBytes = parseDockerSizeBytes(match[2]);
  if (usageBytes === null || limitBytes === null) return { ok: false, code: "unparsable" };
  return { ok: true, code: null, usageBytes, limitBytes };
}

/** Creates a spool problem marker through a guarded open-create: never a
 * write through a record-dir path, which would follow a planted symlink and
 * truncate its target. Returns whether the marker was fully written. */
function createMemorySpoolMarker(recordDir, name) {
  let fd;
  try {
    fd = openSync(
      path.join(recordDir, name),
      fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      0o600,
    );
  } catch {
    return false;
  }
  try {
    if (!fstatSync(fd).isFile()) return false;
    return writeSync(fd, "") === 0;
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/** The default spool write; tests inject a short-write fake through ctx.write. */
function defaultSpoolWrite(fd, line) {
  return writeSync(fd, line);
}

/** Records a persistence failure: drop the marker; the wrapper's sampler
 * carries the outcome in memory, the standalone memory phase reaches the
 * disk. */
function noteSpoolPersistFailure(recordDir, markerFile, updateRecord = true) {
  if (createMemorySpoolMarker(recordDir, markerFile)) return;
  if (updateRecord !== true) return;
  const record = readRecord(recordDir);
  if (record) {
    record.memorySpoolProblem = "write-failed";
    writeRecordQuiet(recordDir, record);
  }
}

/**
 * Appends one sample line to the memory spool: mode 0600, append-only,
 * O_NOFOLLOW and O_NONBLOCK with a regular-file gate on the opened fd, so a
 * planted FIFO or symlink fails the write instead of blocking the wrapper
 * or redirecting it. A short or failed write is a persistence failure, as
 * is the cap; the marker is dropped, else the record gets the flag.
 */
function appendMemorySample(recordDir, sample, write = defaultSpoolWrite, updateRecord = true) {
  let fd;
  try {
    mkdirSync(recordDir, { recursive: true, mode: 0o700 });
    fd = openSync(
      path.join(recordDir, MEMORY_SPOOL_FILE),
      fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_WRONLY |
        fsConstants.O_NOFOLLOW |
        fsConstants.O_NONBLOCK,
      0o600,
    );
    try {
      if (!fstatSync(fd).isFile()) {
        noteSpoolPersistFailure(recordDir, MEMORY_WRITE_FAILED_FILE, updateRecord);
        return false;
      }
      const line = `${JSON.stringify(sample)}\n`;
      const byteLength = Buffer.byteLength(line);
      if (fstatSync(fd).size + byteLength > MEMORY_SPOOL_CAP_BYTES) {
        noteSpoolPersistFailure(recordDir, MEMORY_OVERFLOW_FILE, updateRecord);
        return false;
      }
      const written = write(fd, line);
      if (written !== byteLength) {
        noteSpoolPersistFailure(recordDir, MEMORY_WRITE_FAILED_FILE, updateRecord);
        return false;
      }
      return true;
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  } catch {
    noteSpoolPersistFailure(recordDir, MEMORY_WRITE_FAILED_FILE, updateRecord);
    return false;
  }
}

function emitMemorySampleLine(out, sample) {
  if (sample.code === "no-boot-id") {
    out.emit("memory-sample", `ok=${q("false")}`, `code=${q("no-boot-id")}`);
    return;
  }
  out.emit(
    "memory-sample",
    // an invalid spool line prints utc="none", never a quoted null
    `utc=${q(sample.utc ?? "none")}`,
    `at=${q(sample.at ?? "none")}`,
    `id=${q(sample.id ?? "none")}`,
    `usage=${q(sample.usageBytes === null ? "none" : String(sample.usageBytes))}`,
    `limit=${q(sample.limitBytes === null ? "none" : String(sample.limitBytes))}`,
    `ok=${q(String(sample.ok === true))}`,
    ...(sample.code !== null ? [`code=${q(sample.code)}`] : []),
  );
}

/**
 * One memory sample; never throws — every failure path produces a fixed
 * code and the spool gets the sample either way.
 */
async function takeMemorySample(
  ctx,
  at,
  statsDeadlineMs = MEMORY_STATS_DEADLINE_MS,
  updateRecord = true,
) {
  const { out, recordDir, now } = ctx;
  const bootId = readRecord(recordDir)?.boot?.id;
  const id = isFullId(bootId) ? bootId : null;
  const sample = { utc: now(), at, id, usageBytes: null, limitBytes: null, ok: false, code: null };
  if (id === null) {
    sample.code = "no-boot-id";
  } else {
    const result = await runCommand(
      ctx,
      ["docker", "stats", "--no-stream", "--format", "json", id],
      { deadlineMs: statsDeadlineMs, maxBytes: MEMORY_STATS_MAX_BYTES },
    );
    if (!result.ok) {
      sample.code = result.failCode ?? "command-failed";
    } else if (result.result?.overflow === true) {
      // a capped stats output is a failed sample, never a valid measurement
      sample.code = "output-overflow";
    } else {
      const parsed = parseStatsMemory(result.result?.stdout ?? "", id);
      if (parsed.ok) {
        sample.ok = true;
        sample.usageBytes = parsed.usageBytes;
        sample.limitBytes = parsed.limitBytes;
      } else {
        sample.code = parsed.code;
      }
    }
  }
  const persisted = appendMemorySample(recordDir, sample, ctx.write, updateRecord);
  emitMemorySampleLine(out, sample);
  return { sample, persisted };
}

async function runMemory(ctx) {
  const { out, flags, recordDir } = ctx;
  const at = flags["--at"];
  if (at !== "readiness" && at !== "drain") {
    out.emit("usage-error", "at-invalid");
    return { exitCode: 2, lines: out.lines };
  }
  if (!readRecord(recordDir)) {
    out.emit("record-missing", `phase=${q("memory")}`);
    return { exitCode: 1, lines: out.lines };
  }
  // an evidence failure is recorded (ok=false) and exits 0 — finalize
  // fails closed on the missing phase; an unpersisted sample fails the
  // step through its own exit code
  const { sample, persisted } = await takeMemorySample(ctx, at);
  const exitCode = sample.code === "no-boot-id" || persisted === false ? 1 : 0;
  return { exitCode, lines: out.lines };
}

/** Field-by-field validation; an untrusted spool line never reaches the output raw. */
function parseMemorySpoolLine(line) {
  const invalid = (utc, at) => ({
    utc: utc ?? null,
    at: at ?? null,
    id: null,
    usageBytes: null,
    limitBytes: null,
    ok: false,
    code: "invalid",
  });
  const obj = parseJsonObject(line);
  if (!obj) return invalid(null, null);
  const utc = isIsoUtc(obj.utc) ? obj.utc : null;
  const at = MEMORY_AT_PHASES.includes(obj.at) ? obj.at : null;
  if (utc === null || at === null) return invalid(utc, at);
  const idOk = obj.id === null || (typeof obj.id === "string" && FULL_ID_PATTERN.test(obj.id));
  const byteOk = (v) => v === null || (Number.isSafeInteger(v) && v >= 0);
  const codeOk =
    obj.code === null || (typeof obj.code === "string" && MEMORY_CODE_PATTERN.test(obj.code));
  // an ok record always carries its usage bytes
  const okShapeOk = typeof obj.ok === "boolean" && (obj.ok === false || obj.usageBytes !== null);
  if (!idOk || !byteOk(obj.usageBytes) || !byteOk(obj.limitBytes)) return invalid(utc, at);
  if (!okShapeOk || !codeOk) return invalid(utc, at);
  return {
    utc,
    at,
    id: obj.id,
    usageBytes: obj.usageBytes,
    limitBytes: obj.limitBytes,
    ok: obj.ok,
    code: obj.code,
  };
}

function readMemorySpool(recordDir) {
  const file = readRecordDirFile(path.join(recordDir, MEMORY_SPOOL_FILE), {
    maxBytes: MEMORY_SPOOL_CAP_BYTES,
  });
  if (file.state === "absent") return { state: "absent", samples: [] };
  if (file.state !== "ok") return { state: file.state, samples: [] };
  const samples = [];
  for (const line of (file.text ?? "").split("\n")) {
    if (!line.trim()) continue;
    samples.push(parseMemorySpoolLine(line));
  }
  return { state: "ok", samples };
}

/**
 * Reads the sustained driver's completion record with the same record-dir
 * hygiene; the state names the fail-closed reason and a `startedUtc`
 * outside the load window is stale.
 */
function readLoadResult(recordDir, windowRange) {
  const kind = recordFileKind(recordDir, LOAD_RESULT_FILE);
  if (kind === "absent") return { state: "absent", pass: false, stale: false };
  if (kind !== "regular") return { state: "unreadable", pass: false, stale: false };
  const file = readRecordDirFile(path.join(recordDir, LOAD_RESULT_FILE), {
    maxBytes: LOAD_RESULT_CAP_BYTES,
  });
  if (file.state !== "ok") return { state: "unreadable", pass: false, stale: false };
  const obj = parseJsonObject(file.text ?? "");
  if (!obj) return { state: "unparsable", pass: false, stale: false };
  const keys = Object.keys(obj).sort();
  const expected = ["schema", "verdict", "startedUtc", ...LOAD_RESULT_COUNTERS].sort();
  if (keys.length !== expected.length || keys.join(",") !== expected.join(",")) {
    return { state: "invalid", pass: false, stale: false };
  }
  if (obj.schema !== 1 || (obj.verdict !== "PASS" && obj.verdict !== "FAIL")) {
    return { state: "invalid", pass: false, stale: false };
  }
  if (!isIsoUtc(obj.startedUtc)) return { state: "invalid", pass: false, stale: false };
  for (const key of LOAD_RESULT_COUNTERS) {
    if (!Number.isSafeInteger(obj[key]) || obj[key] < 0) {
      return { state: "invalid", pass: false, stale: false };
    }
  }
  const completed =
    obj.verdict === "PASS" &&
    obj.offered === LOAD_RESULT_OFFERED &&
    obj.admitted === LOAD_RESULT_OFFERED &&
    obj.completed === LOAD_RESULT_OFFERED &&
    LOAD_RESULT_COUNTERS.filter(
      (key) => key !== "offered" && key !== "admitted" && key !== "completed",
    ).every((key) => obj[key] === 0);
  let stale = true;
  if (windowRange !== null) {
    const startMs = Date.parse(windowRange.startUtc);
    const endMs = Date.parse(windowRange.endUtc);
    const startedMs = Date.parse(obj.startedUtc);
    if (startedMs >= startMs && startedMs <= endMs) stale = false;
  }
  return { state: "ok", pass: completed, stale };
}

/** The last byte value in spool order, or null when the list carries none. */
function lastBytes(list) {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].usageBytes !== null) return list[i].usageBytes;
  }
  return null;
}

/**
 * Emits the sustained-load memory evidence: bounded memory-sample lines, a
 * threshold-free summary, and the completeness line the load verdict reads.
 * Returns the missing phases and spool-problem flags.
 */
function emitMemorySection(out, recordDir, bootInspect, bootId, record) {
  const overflow = recordFileKind(recordDir, MEMORY_OVERFLOW_FILE) !== "absent";
  const writeFailed =
    recordFileKind(recordDir, MEMORY_WRITE_FAILED_FILE) !== "absent" ||
    record?.memorySpoolProblem === "write-failed";
  const spool = readMemorySpool(recordDir);
  const unreadable = spool.state !== "ok" && spool.state !== "absent";
  const evidence = spool.samples.map((s) => {
    const corrupt = s.code === "invalid" || (bootId !== null && s.id !== bootId);
    // a corrupt line prints and counts as the fixed invalid shape; an
    // ok:false line with a real code stays a failed measurement
    return corrupt
      ? { ...s, id: null, usageBytes: null, limitBytes: null, ok: false, code: "invalid" }
      : { ...s, validEvidence: s.ok === true };
  });
  const invalid = spool.samples.some(
    (s) => s.code === "invalid" || (bootId !== null && s.id !== bootId),
  );
  for (const sample of evidence.slice(0, MEMORY_PRINT_CAP)) emitMemorySampleLine(out, sample);
  if (evidence.length > MEMORY_PRINT_CAP) {
    out.emit("memory-sample-omitted", `count=${q(String(evidence.length - MEMORY_PRINT_CAP))}`);
  }
  const valid = evidence.filter((s) => s.validEvidence === true);
  const readiness = valid.filter((s) => s.at === "readiness");
  const drain = valid.filter((s) => s.at === "drain");
  const during = valid.filter((s) => s.at === "during-load");
  const baselineBytes = lastBytes(readiness);
  const endBytes = lastBytes(drain);
  let peakBytes = null;
  for (const s of valid) {
    if (s.usageBytes !== null && (peakBytes === null || s.usageBytes > peakBytes)) {
      peakBytes = s.usageBytes;
    }
  }
  // the limit comes from the freshest inspect, else the samples, else unknown
  const inspectMemory = bootInspect?.HostConfig?.Memory;
  const inspectLimit = Number.isInteger(inspectMemory) && inspectMemory > 0 ? inspectMemory : null;
  let limitBytes = inspectLimit;
  let limitSource = "inspect";
  if (limitBytes === null) {
    for (let i = valid.length - 1; i >= 0; i--) {
      if (valid[i].limitBytes !== null) {
        limitBytes = valid[i].limitBytes;
        limitSource = "stats";
        break;
      }
    }
  }
  if (limitBytes === null) limitSource = "none";
  const headroomBytes = limitBytes !== null && peakBytes !== null ? limitBytes - peakBytes : null;
  const headroomPct =
    headroomBytes !== null && limitBytes > 0
      ? ((headroomBytes / limitBytes) * 100).toFixed(1)
      : null;

  const ordered = [...during].sort((a, b) => Date.parse(a.utc) - Date.parse(b.utc));
  const half = Math.floor(ordered.length / 2);
  const meanOf = (list) => {
    const usable = list.filter((s) => s.usageBytes !== null);
    if (usable.length === 0) return null;
    const sum = usable.reduce((acc, s) => acc + s.usageBytes, 0);
    return Math.floor(sum / usable.length + 0.5);
  };
  const firstHalfMeanBytes = meanOf(ordered.slice(0, half));
  const secondHalfMeanBytes = meanOf(ordered.slice(half));
  const trendPoints = ordered.filter((s) => s.usageBytes !== null);
  let trendBytesPerMin = null;
  if (trendPoints.length >= 2) {
    const points = trendPoints.map((s) => ({ t: Date.parse(s.utc), u: s.usageBytes }));
    const meanT = points.reduce((acc, p) => acc + p.t, 0) / points.length;
    const meanU = points.reduce((acc, p) => acc + p.u, 0) / points.length;
    let covariance = 0;
    let variance = 0;
    for (const p of points) {
      covariance += (p.t - meanT) * (p.u - meanU);
      variance += (p.t - meanT) ** 2;
    }
    if (variance > 0) trendBytesPerMin = ((covariance / variance) * 60000).toFixed(3);
  }

  const fmtBytes = (v) => (v === null ? "none" : String(v));
  out.emit(
    "memory-summary",
    `samples=${q(String(spool.samples.length))}`,
    `valid=${q(String(valid.length))}`,
    `failed=${q(String(spool.samples.length - valid.length))}`,
    `baselineBytes=${q(fmtBytes(baselineBytes))}`,
    `peakBytes=${q(fmtBytes(peakBytes))}`,
    `endBytes=${q(fmtBytes(endBytes))}`,
    `limitBytes=${q(fmtBytes(limitBytes))}`,
    `limitSource=${q(limitSource)}`,
    `headroomBytes=${q(fmtBytes(headroomBytes))}`,
    `headroomPct=${q(headroomPct ?? "none")}`,
    `duringLoadSamples=${q(String(during.length))}`,
    `firstHalfMeanBytes=${q(fmtBytes(firstHalfMeanBytes))}`,
    `secondHalfMeanBytes=${q(fmtBytes(secondHalfMeanBytes))}`,
    `trendBytesPerMin=${q(trendBytesPerMin ?? "none")}`,
  );
  const missing = MEMORY_AT_PHASES.filter((at) => !valid.some((s) => s.at === at));
  // complete means every phase sampled AND no spool problem
  const problems = {
    unreadable,
    overflow,
    writeFailed,
    invalid,
  };
  const firstProblem = unreadable
    ? "spool-unreadable"
    : overflow
      ? "spool-overflow"
      : writeFailed
        ? "spool-write-failed"
        : invalid
          ? "spool-invalid"
          : null;
  out.emit(
    "memory-evidence",
    `complete=${q(String(missing.length === 0 && firstProblem === null))}`,
    `missing=${q(missing.join(","))}`,
    ...(firstProblem !== null ? [`reason=${q(firstProblem)}`] : []),
  );
  return { missing, problems };
}

// ---------------------------------------------------------------------------
// finalize
// ---------------------------------------------------------------------------

const SELF_TEST_BOOT = {
  id: "0".repeat(64),
  imageId: `sha256:${"f".repeat(64)}`,
  restartCount: 1,
  oomKilled: false,
  status: "running",
  health: "healthy",
  startedAt: "1970-01-01T00:00:02.000Z",
};

function runSelfTest(ctx) {
  const { out } = ctx;
  out.emit("self-test", `fixture=${q("built-in")}`, `docker=${q("disabled")}`);
  out.emit("workload-cutoff", `utc=${q("1970-01-01T00:10:00.000Z")}`);
  out.emit("lifecycle-cutoff", `utc=${q("1970-01-01T00:10:01.000Z")}`);
  emitBootCheckpoint(out, SELF_TEST_BOOT);
  out.emit(
    "restart-evidence",
    `kind=${q("restart-count")}`,
    `source=${q("boot-checkpoint")}`,
    `restartCount=${q(String(SELF_TEST_BOOT.restartCount))}`,
  );
  out.emit("verdict", VERDICTS.UNSTABLE, `reason=${q("restart-count")}`);
  out.emit("abnormal-final-state", "false");
  out.emit("cleanup-status", "skipped", `reason=${q("self-test")}`);
  return { exitCode: 1, lines: out.lines };
}

function readEventsFile(recordDir) {
  const file = readRecordDirFile(recordPaths(recordDir).events, {
    maxBytes: EVENTS_FILE_CAP_BYTES,
  });
  return file.state === "ok" ? parseJsonLines(file.text ?? "") : null;
}

function collectLifecycleEvents(evidence, knownIds) {
  const byKey = new Map();
  for (const raw of [...(evidence.liveEvents ?? []), ...(evidence.replayEvents ?? [])]) {
    const id = raw?.Actor?.ID;
    if (!isFullId(id) || !knownIds.includes(id)) continue;
    const action = raw.Action;
    if (typeof action !== "string" || !isLifecycleAction(action)) continue;
    const timeNano = typeof raw.timeNano === "number" ? raw.timeNano : Number(raw.time);
    const parsedExit = Number.parseInt(raw.Actor?.Attributes?.exitCode, 10);
    const key = `${timeNano}|${action}|${id}`;
    byKey.set(key, {
      action,
      id,
      timeNano: Number.isFinite(timeNano) ? timeNano : 0,
      exitCode:
        Number.isInteger(parsedExit) && parsedExit >= 0 && parsedExit <= 255 ? parsedExit : null,
    });
  }
  const events = [...byKey.values()].sort(
    (a, b) => a.timeNano - b.timeNano || (a.action < b.action ? -1 : 1),
  );
  // The first start of a container inside the window is its initial boot
  // start; only a later start of the same id can be restart evidence.
  const seenInitialStart = new Set();
  const evidenceEvents = [];
  for (const ev of events) {
    if (ev.action === "start" && !seenInitialStart.has(ev.id)) {
      seenInitialStart.add(ev.id);
      continue;
    }
    evidenceEvents.push(ev);
  }
  return { events, evidenceEvents };
}

function emitEvents(out, evidence, knownIds) {
  const all = [...(evidence.liveEvents ?? []), ...(evidence.replayEvents ?? [])];
  const unknownIdCount = all.filter((raw) => {
    const id = raw?.Actor?.ID;
    return !(isFullId(id) && knownIds.includes(id));
  }).length;
  out.emit("events-unknown-id-count", `count=${q(String(unknownIdCount))}`);
  const { events, evidenceEvents } = collectLifecycleEvents(evidence, knownIds);
  // health transitions keep their suffixed action text, so the health count
  // matches on the prefix the bare name shares with every suffixed variant
  const count = (action) =>
    events.filter((ev) =>
      action === "health_status" ? ev.action.startsWith(action) : ev.action === action,
    ).length;
  out.emit(
    "event-count",
    `oom=${q(String(count("oom")))}`,
    `die=${q(String(count("die")))}`,
    `start=${q(String(count("start")))}`,
    `restart=${q(String(count("restart")))}`,
    `health_status=${q(String(count("health_status")))}`,
  );
  for (const ev of events.slice(0, 200)) {
    out.emit(
      "event",
      `action=${q(ev.action)}`,
      `id=${q(ev.id)}`,
      `timeNano=${q(String(ev.timeNano))}`,
      ...(ev.exitCode !== null ? [`exitCode=${q(String(ev.exitCode))}`] : []),
    );
  }
  if (events.length > 200) out.emit("event-omitted", `count=${q(String(events.length - 200))}`);
  return { events, evidenceEvents };
}

function analyzeEvidence({ record, evidence, service, knownIds, recordProblems }) {
  const unstableTriggers = [];
  const addTrigger = (kind, ...detailParts) => unstableTriggers.push({ kind, detailParts });

  if (record?.boot && Number.isInteger(record.boot.restartCount) && record.boot.restartCount > 0) {
    addTrigger(
      "restart-count",
      `source=${q("boot-checkpoint")}`,
      `restartCount=${q(String(record.boot.restartCount))}`,
    );
  }
  if (record?.boot?.oomKilled === true) {
    addTrigger("oom-killed", `source=${q("boot-checkpoint")}`);
  }
  for (const [id, inspect] of evidence.inspects) {
    if (Number.isInteger(inspect.RestartCount) && inspect.RestartCount > 0) {
      addTrigger(
        "restart-count",
        `source=${q("inspect")}`,
        `id=${q(id)}`,
        `restartCount=${q(String(inspect.RestartCount))}`,
      );
    }
    if (inspect.State?.OOMKilled === true) {
      addTrigger("oom-killed", `source=${q("inspect")}`, `id=${q(id)}`);
    }
    if (inspect.State?.Restarting === true) {
      addTrigger("restarting", `source=${q("inspect")}`, `id=${q(id)}`);
    }
  }

  const { evidenceEvents } = collectLifecycleEvents(evidence, knownIds);
  const died = new Map();
  const startedAfterDie = new Set();
  const oomNotified = new Set();
  for (const ev of evidenceEvents) {
    if (ev.action === "die") died.set(ev.id, ev);
    else if (ev.action === "oom") oomNotified.add(ev.id);
    else if (ev.action === "start" && died.has(ev.id)) startedAfterDie.add(ev.id);
  }
  for (const id of startedAfterDie)
    addTrigger("start-after-die", `source=${q("events")}`, `id=${q(id)}`);
  for (const id of oomNotified) {
    if (died.has(id)) {
      addTrigger(
        "oom-kill-correlated",
        `source=${q("events")}`,
        `id=${q(id)}`,
        `dieExitCode=${q(String(died.get(id).exitCode ?? "none"))}`,
      );
    }
  }

  const inconclusive = (reason) => ({ verdict: VERDICTS.INCONCLUSIVE, reason, unstableTriggers });
  // only a string project narrows discovery; null means unresolved, and any
  // malformed value (already a record problem) filters like unresolved
  // instead of silently matching nothing
  const projectFilter = typeof record?.project === "string" ? record.project : null;
  const unstableReasons = {
    "restart-count": "restart-count",
    "oom-killed": "oom-killed",
    restarting: "restarting",
    "start-after-die": "start-after-die",
    "oom-kill-correlated": "oom-kill-correlated",
  };
  const unstable = () => ({
    verdict: VERDICTS.UNSTABLE,
    reason: unstableReasons[unstableTriggers[0].kind],
    unstableTriggers,
  });

  if (recordProblems.length > 0) {
    // a corrupt or irregular record is fail-closed: INCONCLUSIVE unless real
    // instability was proven from discovered evidence
    if (unstableTriggers.length > 0) return unstable();
    return inconclusive(recordProblems[0]);
  }
  if (!record) {
    // a failed or skipped ps discovery is an evidence failure, never "no API
    // container": NOT_ATTEMPTED needs a successful discovery that found nothing
    if (evidence.psRows === null) return inconclusive("evidence-command-failure");
    const apiRows = filterApiRows(evidence.psRows, service ?? DEFAULT_SERVICE, null);
    if (apiRows.length === 0 && unstableTriggers.length === 0)
      return { verdict: VERDICTS.NOT_ATTEMPTED, reason: null, unstableTriggers };
    return inconclusive("missing-observation-start");
  }
  const apiDiscovered =
    evidence.psRows && service
      ? filterApiRows(evidence.psRows, service, projectFilter).length > 0
      : false;
  if (
    record.bootAttempted !== true &&
    unstableTriggers.length === 0 &&
    !apiDiscovered &&
    evidence.psRows !== null
  ) {
    return { verdict: VERDICTS.NOT_ATTEMPTED, reason: null, unstableTriggers };
  }
  if (unstableTriggers.length > 0) return unstable();
  if (evidence.psRows === null) return inconclusive("evidence-command-failure");
  if (record.bootAttempted !== true) return inconclusive("boot-not-attempted-with-api");
  for (const id of oomNotified) {
    if (!died.has(id)) return inconclusive("lone-oom-notification");
  }
  if (evidence.inspectFailed || evidence.logsFailed || evidence.replayFailed) {
    return inconclusive("evidence-command-failure");
  }
  const finalIds = filterApiRows(evidence.psRows, service, projectFilter)
    .map((row) => row.ID)
    .filter(isFullId);
  const bootId = record.boot?.id;
  if (!bootId || !isFullId(bootId)) return inconclusive("missing-boot-id");
  if (finalIds.length > 0 && !finalIds.includes(bootId))
    return inconclusive("changed-container-id");
  if (finalIds.length === 0) return inconclusive("missing-boot-id");
  if (!evidence.inspects.has(bootId)) return inconclusive("missing-inspect-data");
  // capture completeness: the record must show the spooler actually started,
  // the status file must agree, the close handshake must confirm a
  // cooperative stop, and the spool must hold the boot's own start and
  // health events — a capture that never observed the boot proves nothing
  if (record.captureStatus !== "started") return inconclusive("capture-not-started");
  if (evidence.captureStatus === null || evidence.captureStatus === "failed") {
    return inconclusive("capture-failed");
  }
  if (evidence.captureStatus !== "stopped") return inconclusive("capture-incomplete");
  const close = evidence.captureClose;
  if (!close || close.ok !== true || close.wasRunning === false || evidence.liveEventsIncomplete) {
    return inconclusive("capture-incomplete");
  }
  const spoolBootActions = (evidence.liveEvents ?? [])
    .filter((raw) => raw?.Actor?.ID === bootId)
    .map((raw) => raw.Action);
  const spoolHasStart = spoolBootActions.some((action) => action === "start");
  const spoolHasHealth = spoolBootActions.some(
    (action) => typeof action === "string" && action.startsWith("health_status"),
  );
  if (!spoolHasStart || !spoolHasHealth) return inconclusive("capture-no-boot-events");
  const blocking = evidenceEvents.filter((ev) => BLOCKING_ACTIONS.has(ev.action));
  if (blocking.length > 0) return inconclusive("lifecycle-event-present");
  return { verdict: VERDICTS.PASS, reason: null, unstableTriggers };
}

function analyzeAbnormalFinalState({ record, evidence }) {
  const inspects = [...evidence.inspects.values()];
  if (inspects.length === 0) return { state: "unknown", detail: null };
  for (const inspect of inspects) {
    const status = inspect.State?.Status;
    if (typeof status === "string" && status !== "running")
      return { state: true, detail: `status=${status}` };
  }
  const bootInspect = record?.boot?.id ? evidence.inspects.get(record.boot.id) : null;
  if (bootInspect) {
    const health = bootInspect.State?.Health?.Status;
    if (health !== "healthy") {
      return { state: true, detail: `health=${typeof health === "string" ? health : "absent"}` };
    }
  }
  return { state: false, detail: null };
}

/**
 * The one log-scan entry point. Parses EVERY line of the collected log text
 * in a single pass — counts over the full window, never over a display
 * sample — while keeping only bounded sample lists for display. The
 * budget-facing classification (incoming, completions, 429 completions,
 * rate-limit rejections, per-window traffic, request-id joins) is collected
 * in the same pass so the budget gate counts what the log analysis counted.
 */
export function scanLogText(text, { windowRanges = [], interestingReqIds = new Set() } = {}) {
  const scan = {
    totalLines: 0,
    structuredCount: 0,
    nonJsonCount: 0,
    malformedRecords: 0,
    levelCounts: new Map(),
    msgCounts: new Map(),
    statusCounts: new Map(),
    warnErrorSample: [],
    firstSample: [],
    lastSample: [],
    incoming: 0,
    completions: 0,
    completions429: 0,
    rejections429: 0,
    rejectionsOther: 0,
    completion429ReqIds: new Set(),
    rejectionReqIds: new Set(),
    traffic: new Map(windowRanges.map((w) => [w.name, 0])),
    completion429Sample: [],
    rejectionSample: [],
    join: new Map(),
    // reqId -> { method, url } of seen incoming records, bounded like the
    // histograms; past the cap a reqId joins to nothing rather than a guess
    incomingRequests: new Map(),
  };
  const windowMs = windowRanges.map((w) => ({
    name: w.name,
    startMs: Date.parse(w.startUtc),
    endMs: Date.parse(w.endUtc),
  }));
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const line = nl === -1 ? text.slice(start) : text.slice(start, nl);
    start = nl === -1 ? text.length : nl + 1;
    if (line.length === 0) continue;
    scan.totalLines++;
    const entry = parseLogLine(line);
    if (!entry.structured) {
      scan.nonJsonCount++;
      // a payload that looks like JSON but does not parse is malformed
      // evidence — counted fail-closed, unlike a plain non-JSON line
      if (entry.jsonish) scan.malformedRecords++;
      rememberSample(scan.firstSample, scan.lastSample, entry);
      continue;
    }
    scan.structuredCount++;
    rememberSample(scan.firstSample, scan.lastSample, entry);
    bumpHistogram(scan.levelCounts, entry.level);
    if (entry.msg) bumpHistogram(scan.msgCounts, entry.msg);
    if (entry.statusCode !== null) bumpHistogram(scan.statusCounts, String(entry.statusCode));
    if (entry.level === "warn" || entry.level === "error" || entry.level === "fatal") {
      if (scan.warnErrorSample.length < 50) scan.warnErrorSample.push(entry);
    }
    // budget classification over the same pass; the message compares
    // trimmed so framing whitespace cannot hide a record from its
    // classification
    const msg = entry.msg === null ? null : entry.msg.trim();
    if (msg === "incoming request" && entry.reqId !== null) {
      scan.incoming++;
      if (
        !scan.incomingRequests.has(entry.reqId) &&
        scan.incomingRequests.size < HISTOGRAM_KEY_CAP
      ) {
        // entry.method/url are already validated (SAFE_METHODS, urlPathOnly)
        scan.incomingRequests.set(entry.reqId, { method: entry.method, url: entry.url });
      }
      // Per-window traffic note: the Compose healthchecks hit /health every
      // 5 s, so `incoming >= 1` inside a recorded window proves the API log
      // covered that window — it is not proof of suite traffic by itself.
      const timeMs = entry.time !== null ? Date.parse(entry.time) : Number.NaN;
      if (Number.isFinite(timeMs)) {
        for (const w of windowMs) {
          if (timeMs >= w.startMs && timeMs <= w.endMs)
            scan.traffic.set(w.name, (scan.traffic.get(w.name) ?? 0) + 1);
        }
      }
    } else if (msg === "request completed") {
      // a completion without an integer status is malformed evidence —
      // counted, never treated as a clean completion
      if (entry.statusCode === null) {
        scan.malformedRecords++;
      } else {
        scan.completions++;
        if (entry.statusCode === 429) {
          scan.completions429++;
          if (entry.reqId !== null) scan.completion429ReqIds.add(entry.reqId);
          if (scan.completion429Sample.length < BUDGET_SAMPLE_CAP)
            scan.completion429Sample.push(entry);
          noteJoin(scan.join, interestingReqIds, entry.reqId, "completion429");
        }
      }
    } else if (msg === "request rejected") {
      // A rejection with a 429 status or the validated "rate-limited" code is
      // the same 429 rejection either way; any OTHER integer status is a mapped
      // client error, counted informationally, never a problem; neither marker
      // means malformed evidence.
      if (entry.errStatusCode === 429 || entry.errCode === RATE_LIMITED_CODE) {
        scan.rejections429++;
        if (entry.reqId !== null) scan.rejectionReqIds.add(entry.reqId);
        if (scan.rejectionSample.length < BUDGET_SAMPLE_CAP) scan.rejectionSample.push(entry);
        noteJoin(scan.join, interestingReqIds, entry.reqId, "rejection");
      } else if (entry.errStatusCode !== null) {
        scan.rejectionsOther++;
      } else {
        scan.malformedRecords++;
      }
    }
  }
  return scan;
}

/** Counts one histogram key; the cardinality cap rationale sits at the constant. */
function bumpHistogram(map, key) {
  const stored = map.size >= HISTOGRAM_KEY_CAP && !map.has(key) ? HISTOGRAM_OVERFLOW_KEY : key;
  map.set(stored, (map.get(stored) ?? 0) + 1);
}

function rememberSample(first, last, entry) {
  if (first.length < 10) first.push(entry);
  last.push(entry);
  if (last.length > 10) last.shift();
}

function noteJoin(join, interestingReqIds, reqId, flag) {
  if (reqId === null || !interestingReqIds.has(reqId)) return;
  const flags = join.get(reqId) ?? { completion429: false, rejection: false };
  flags[flag] = true;
  join.set(reqId, flags);
}

function emitLogAnalysis(out, scan, service, bytes, sourceTruncated) {
  out.emit(
    "logs",
    `service=${q(service)}`,
    `lines=${q(String(scan.totalLines))}`,
    `bytes=${q(String(bytes))}`,
    `structured=${q(String(scan.structuredCount))}`,
    `nonjson=${q(String(scan.nonJsonCount))}`,
    `malformed=${q(String(scan.malformedRecords))}`,
  );
  out.emit("logs-truncated", `truncated=${q(String(sourceTruncated))}`);

  out.emit(
    "log-levels",
    ...[...scan.levelCounts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(0, 8)
      .map(([level, n]) => `${q(level)}=${q(String(n))}`),
  );
  for (const [msg, n] of topEntries(scan.msgCounts, 15))
    out.emit("log-msg-count", `count=${q(String(n))}`, `msg=${q(msg)}`);
  for (const [code, n] of topEntries(scan.statusCounts, 15))
    out.emit("log-status-count", `count=${q(String(n))}`, `code=${q(code)}`);

  out.emit("log-warn-error-count", `count=${q(String(countWarnError(scan)))}`);
  for (const entry of scan.warnErrorSample.slice(0, 50))
    out.emit("log-line", `scope=${q("warn-error")}`, ...logEntryFields(entry));
  scan.firstSample.forEach((entry, i) =>
    out.emit(
      "log-line",
      `scope=${q("first")}`,
      `index=${q(String(i))}`,
      ...(entry.structured ? logEntryFields(entry) : [`nonjson=${q("true")}`]),
    ),
  );
  scan.lastSample.forEach((entry, i) =>
    out.emit(
      "log-line",
      `scope=${q("last")}`,
      `index=${q(String(scan.totalLines - scan.lastSample.length + i))}`,
      ...(entry.structured ? logEntryFields(entry) : [`nonjson=${q("true")}`]),
    ),
  );
  // non-JSON lines are counted, never printed: their content is untrusted
  out.emit("log-nonjson-count", `count=${q(String(scan.nonJsonCount))}`);
}

/** The full warn/error count; the display sample list stays capped. */
function countWarnError(scan) {
  let total = 0;
  for (const level of ["warn", "error", "fatal"]) total += scan.levelCounts.get(level) ?? 0;
  return total;
}

function topEntries(map, limit) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit);
}

function logEntryFields(entry) {
  const parts = [`time=${q(entry.time ?? "none")}`];
  if (entry.level) parts.push(`level=${q(entry.level)}`);
  if (entry.reqId !== null) parts.push(`reqId=${q(entry.reqId)}`);
  if (entry.msg !== null) parts.push(`msg=${q(entry.msg)}`);
  if (entry.method !== null) parts.push(`method=${q(entry.method)}`);
  if (entry.url !== null) parts.push(`url=${q(entry.url)}`);
  if (entry.statusCode !== null) parts.push(`statusCode=${q(String(entry.statusCode))}`);
  if (entry.responseTime !== null) parts.push(`responseTime=${q(String(entry.responseTime))}`);
  return parts;
}

function parseLogLine(raw) {
  const cut = raw.indexOf(" ");
  const ts = (cut === -1 ? raw : raw.slice(0, cut)).slice(0, 40);
  // framing whitespace after the timestamp prefix (a second separator
  // space, a trailing newline from the log encoder) must not hide a json
  // payload from its parse or from the jsonish malformed check
  const payload = (cut === -1 ? "" : raw.slice(cut + 1)).trim();
  let obj = null;
  if (payload.startsWith("{")) {
    const parsed = parseJsonObject(payload);
    if (parsed) obj = parsed;
  }
  if (!obj) return { structured: false, raw, jsonish: payload.startsWith("{") };
  const reqId =
    (typeof obj.reqId === "string" && REQ_ID_PATTERN.test(obj.reqId)) ||
    (Number.isInteger(obj.reqId) && obj.reqId >= 0)
      ? String(obj.reqId)
      : null;
  // Fastify's built-in logger nests the serialized req/res objects
  // (req.method, req.url, res.statusCode); fall back to a top-level field
  // only when the nested object is absent
  const reqObj = obj.req && typeof obj.req === "object" ? obj.req : null;
  const resObj = obj.res && typeof obj.res === "object" ? obj.res : null;
  const rawMethod = reqObj ? reqObj.method : obj.method;
  const rawUrl = reqObj ? reqObj.url : obj.url;
  const rawStatusCode = resObj ? resObj.statusCode : obj.statusCode;
  // the serialized err object carries statusCode only when the error itself
  // held it as an own enumerable property — which is exactly the shape the
  // rate limiter's default rejection error has (plain Error + statusCode 429)
  const errObj = obj.err && typeof obj.err === "object" ? obj.err : null;
  const errStatusCode =
    errObj &&
    Number.isInteger(errObj.statusCode) &&
    errObj.statusCode >= 100 &&
    errObj.statusCode <= 599
      ? errObj.statusCode
      : null;
  const errCode =
    errObj && typeof errObj.code === "string" && RATE_LIMITED_CODE_PATTERN.test(errObj.code)
      ? errObj.code
      : null;
  return {
    structured: true,
    time: ts,
    level: levelLabel(obj.level),
    reqId,
    msg: typeof obj.msg === "string" ? obj.msg.slice(0, 120) : null,
    method: typeof rawMethod === "string" && SAFE_METHODS.has(rawMethod) ? rawMethod : null,
    url: typeof rawUrl === "string" ? urlPathOnly(rawUrl) : null,
    statusCode: Number.isInteger(rawStatusCode) ? rawStatusCode : null,
    errStatusCode,
    errCode,
    responseTime:
      typeof obj.responseTime === "number" && Number.isFinite(obj.responseTime)
        ? obj.responseTime
        : null,
  };
}

function levelLabel(level) {
  if (typeof level === "number" && PINO_LEVELS[level]) return PINO_LEVELS[level];
  if (typeof level === "string" && /^[a-z]{1,10}$/.test(level)) return level;
  return "unknown";
}

// ---------------------------------------------------------------------------
// request budget gate
// ---------------------------------------------------------------------------

/**
 * Reads the helper-failure spool under the same record-dir hygiene as the
 * other record files. An absent file is zero helper failures — legitimate
 * only because the server log is the primary source and must itself be
 * complete. An irregular or unreadable file is an incomplete source, and
 * every unparsable or invalid line is counted, never dropped silently.
 */
function readHelperFailures(recordDir) {
  const file = readRecordDirFile(path.join(recordDir, HELPER_FAILURES_FILE), {
    maxBytes: HELPER_FAILURES_CAP_BYTES,
  });
  if (file.state === "absent") return { state: "absent", failures: [], invalid: 0 };
  if (file.state !== "ok") return { state: file.state, failures: [], invalid: 0 };
  const failures = [];
  let invalid = 0;
  for (const line of (file.text ?? "").split("\n")) {
    if (!line.trim()) continue;
    const failure = parseHelperFailure(line);
    if (failure) failures.push(failure);
    else invalid++;
  }
  return { state: "ok", failures, invalid };
}

/** Field-by-field validation; an untrusted record never reaches the output. */
function parseHelperFailure(line) {
  const obj = parseJsonObject(line);
  if (!obj || obj.schema !== 1) return null;
  const label =
    typeof obj.label === "string" && obj.label.length > 0 && obj.label.length <= 200
      ? obj.label
      : null;
  const klass = HELPER_CLASSES.includes(obj.class) ? obj.class : null;
  const utc = isIsoUtc(obj.utc) ? obj.utc : null;
  const location =
    typeof obj.location === "string" && obj.location.length > 0 && obj.location.length <= 300
      ? obj.location
      : null;
  if (!label || !klass || !utc || !location) return null;
  const rawStatus = obj.status;
  const status =
    Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
  // Row consistency: http and body-transfer rows carry the observed status,
  // connection rows none — any present-but-invalid status value makes the
  // whole line invalid, counted with the other unparsable spool lines.
  if (klass !== "connection" && status === null) return null;
  if (klass === "connection" && rawStatus !== undefined && rawStatus !== null) return null;
  const requestId =
    typeof obj.requestId === "string" && REQ_ID_PATTERN.test(obj.requestId) ? obj.requestId : null;
  const code = typeof obj.code === "string" && HELPER_CODE_PATTERN.test(obj.code) ? obj.code : null;
  return {
    label,
    class: klass,
    utc,
    status,
    requestId,
    location,
    code,
    limiter: parseLimiter(obj.limiter),
  };
}

function parseLimiter(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const fields = {};
  let any = false;
  for (const key of ["limit", "remaining", "reset", "retryAfter"]) {
    const value = raw[key];
    const valid = Number.isInteger(value) && value >= 0 && value <= 999999999;
    fields[key] = valid ? value : null;
    if (valid) any = true;
  }
  return any ? fields : null;
}

/** The finalizer's own expected ordered windows for a matrix job. */
function parseRecordWindows(record) {
  const raw = record?.windows;
  if (!Array.isArray(raw)) return { windows: [], invalid: 0 };
  const windows = [];
  let invalid = 0;
  for (const w of raw) {
    // a window name must match the pattern the workload wrapper enforces;
    // anything else never reaches the budget lines and is counted instead
    if (
      w &&
      typeof w === "object" &&
      typeof w.name === "string" &&
      WINDOW_NAME_PATTERN.test(w.name)
    ) {
      windows.push({
        name: w.name,
        startUtc: isIsoUtc(w.startUtc) ? w.startUtc : null,
        endUtc: isIsoUtc(w.endUtc) ? w.endUtc : null,
        exitCode: Number.isInteger(w.exitCode) ? w.exitCode : null,
        signal: typeof w.signal === "string" && w.signal.length <= 32 ? w.signal : null,
        timeout: w.timeout === true,
      });
    } else {
      invalid++;
    }
  }
  return { windows, invalid };
}

/**
 * The single valid window per expected suite name: at most one range each,
 * start strictly before end. A duplicated or inverted record entry never
 * participates, so per-line traffic attribution stays bounded by the
 * expected windows of the finalize mode no matter what the record holds.
 */
function validExpectedWindowRanges(windows, expectedWindows) {
  const ranges = [];
  for (const name of expectedWindows) {
    const window = windows.find(
      (candidate) =>
        candidate.name === name &&
        candidate.startUtc !== null &&
        candidate.endUtc !== null &&
        Date.parse(candidate.startUtc) < Date.parse(candidate.endUtc),
    );
    if (window) ranges.push({ name, startUtc: window.startUtc, endUtc: window.endUtc });
  }
  return ranges;
}

/**
 * Emits the whole budget section (per-window lines, coverage, traffic,
 * counts, sanitized matched records, helper correlation, verdict), returns
 * the verdict for the exit logic to combine with the stability verdict;
 * every printed value is validated, vocabulary fixed, samples bounded.
 */
function emitBudgetSection(
  out,
  { record, evidence, helperReport, mode, analysis, observationStartUtc, workloadCutoffUtc },
) {
  if (analysis.verdict === VERDICTS.NOT_ATTEMPTED) {
    out.emit("budget-verdict", "not-applicable");
    return { verdict: "not-applicable", reason: null };
  }

  const { windows, invalid: invalidWindowNames } = parseRecordWindows(record);
  const expectedWindows = expectedWindowsForMode(mode);
  if (invalidWindowNames > 0) {
    out.emit("budget-window-invalid", `count=${q(String(invalidWindowNames))}`);
  }
  // bounded samples: past the cap the windows are counted, not printed
  for (const w of windows.slice(0, BUDGET_SAMPLE_CAP)) {
    const durationMs =
      w.startUtc !== null && w.endUtc !== null
        ? Date.parse(w.endUtc) - Date.parse(w.startUtc)
        : null;
    out.emit(
      "budget-window",
      `name=${q(w.name)}`,
      `start=${q(w.startUtc ?? "none")}`,
      `end=${q(w.endUtc ?? "none")}`,
      `exit=${q(w.exitCode === null ? "none" : String(w.exitCode))}`,
      ...(w.signal !== null ? [`signal=${q(w.signal)}`] : []),
      `durationMs=${q(durationMs === null ? "none" : String(durationMs))}`,
    );
  }
  if (windows.length > BUDGET_SAMPLE_CAP) {
    out.emit("budget-window-omitted", `count=${q(String(windows.length - BUDGET_SAMPLE_CAP))}`);
  }

  const bootFailed =
    record?.bootAttempted === true &&
    Number.isInteger(record?.bootExitCode) &&
    record.bootExitCode !== 0;
  const coverage = [];
  let duplicateCount = 0;
  for (const [index, name] of expectedWindows.entries()) {
    const entries = windows.filter((w) => w.name === name);
    // exactly one valid window per expected suite: a second record entry is
    // a duplicate (tampered or buggy record), and dates that do not order
    // are invalid — both fail that suite's coverage closed
    if (entries.length > 1) {
      duplicateCount += entries.length - 1;
      coverage.push({ name, status: "duplicate" });
      continue;
    }
    const window = entries[0];
    if (
      window &&
      window.startUtc !== null &&
      window.endUtc !== null &&
      Date.parse(window.startUtc) < Date.parse(window.endUtc)
    ) {
      coverage.push({ name, status: "complete" });
      continue;
    }
    if (window && window.startUtc !== null && window.endUtc !== null) {
      coverage.push({ name, status: "invalid" });
      continue;
    }
    // a missing window is skipped-after-failure only when an earlier
    // expected window failed or was itself unrecordable, or the boot failed;
    // otherwise it is an unexplained gap
    const earlierFailed =
      bootFailed ||
      coverage.some((c) => c.status !== "complete") ||
      windows.some(
        (w) =>
          expectedWindows.indexOf(w.name) !== -1 &&
          expectedWindows.indexOf(w.name) < index &&
          w.exitCode !== null &&
          w.exitCode !== 0,
      );
    if (window && window.startUtc !== null) coverage.push({ name, status: "interrupted" });
    else if (earlierFailed) coverage.push({ name, status: "skipped-after-failure" });
    else coverage.push({ name, status: "gap" });
  }
  if (duplicateCount > 0) {
    out.emit("budget-window-duplicate", `count=${q(String(duplicateCount))}`);
  }
  const coverageStatus = coverage.every((c) => c.status === "complete")
    ? "complete"
    : coverage.find((c) => c.status !== "complete").status;
  const coverageProblem = coverage.find((c) => c.status !== "complete");
  out.emit(
    "budget-coverage",
    `observationStart=${q(observationStartUtc || "none")}`,
    `workloadCutoff=${q(workloadCutoffUtc || "none")}`,
    `expected=${q(expectedWindows.join(","))}`,
    `status=${q(coverageStatus)}`,
    ...(coverageProblem
      ? [`reason=${q(`window-${coverageProblem.name}-${coverageProblem.status}`)}`]
      : []),
  );

  const scan = evidence.logScan;
  for (const name of expectedWindows) {
    out.emit(
      "budget-traffic",
      `name=${q(name)}`,
      `incoming=${q(String(scan ? (scan.traffic.get(name) ?? 0) : 0))}`,
    );
  }

  const helperFailures = helperReport?.failures ?? [];
  const classCount = (klass) => helperFailures.filter((f) => f.class === klass).length;
  const helper429s = helperFailures.filter((f) => f.class === "http" && f.status === 429);
  const matched429 = helper429s.filter((f) => {
    const flags = f.requestId !== null ? scan?.join.get(f.requestId) : undefined;
    return flags !== undefined && flags.completion429;
  });
  const pairs429 = scan
    ? [...scan.completion429ReqIds].filter((id) => scan.rejectionReqIds.has(id)).length
    : 0;
  out.emit(
    "budget-helpers",
    `state=${q(helperReport?.state ?? "absent")}`,
    `count=${q(String(helperFailures.length))}`,
    `invalid=${q(String(helperReport?.invalid ?? 0))}`,
  );
  out.emit(
    "budget-counts",
    `incoming=${q(String(scan?.incoming ?? 0))}`,
    `completions=${q(String(scan?.completions ?? 0))}`,
    `completions429=${q(String(scan?.completions429 ?? 0))}`,
    `rejections429=${q(String(scan?.rejections429 ?? 0))}`,
    // informational: mapped non-429 client errors are valid rejections,
    // never a budget problem
    `rejectionsOther=${q(String(scan?.rejectionsOther ?? 0))}`,
    `pairs429=${q(String(pairs429))}`,
    `helperFailures=${q(String(helperFailures.length))}`,
    `helperHttp=${q(String(classCount("http")))}`,
    `helperConnection=${q(String(classCount("connection")))}`,
    `helperBodyTransfer=${q(String(classCount("body-transfer")))}`,
    `helper429=${q(String(helper429s.length))}`,
    `helper429Matched=${q(String(matched429.length))}`,
    `helperInvalid=${q(String(helperReport?.invalid ?? 0))}`,
  );

  for (const entry of scan?.completion429Sample ?? []) {
    out.emit(
      "budget-record",
      `source=${q("completion")}`,
      ...budgetRecordFields(entry, scan?.incomingRequests),
    );
  }
  for (const entry of scan?.rejectionSample ?? []) {
    out.emit(
      "budget-record",
      `source=${q("rejection")}`,
      ...budgetRecordFields(entry, scan?.incomingRequests),
    );
  }

  // bounded samples: past the cap the failures are counted, not printed
  helperFailures.slice(0, BUDGET_SAMPLE_CAP).forEach((failure, index) => {
    const flags = failure.requestId !== null ? scan?.join.get(failure.requestId) : undefined;
    const serverMatch =
      flags === undefined || flags === null
        ? "none"
        : flags.completion429 && flags.rejection
          ? "joined"
          : flags.completion429
            ? "completion"
            : flags.rejection
              ? "rejection"
              : "none";
    out.emit(
      "budget-helper",
      `index=${q(String(index))}`,
      `utc=${q(failure.utc)}`,
      `label=${q(failure.label)}`,
      `class=${q(failure.class)}`,
      `status=${q(failure.status === null ? "none" : String(failure.status))}`,
      `requestId=${q(failure.requestId ?? "none")}`,
      `serverMatch=${q(serverMatch)}`,
      ...limiterFields(failure.limiter),
    );
  });
  if (helperFailures.length > BUDGET_SAMPLE_CAP) {
    out.emit(
      "budget-helper-omitted",
      `count=${q(String(helperFailures.length - BUDGET_SAMPLE_CAP))}`,
    );
  }

  // Incompleteness first, in EVERY mode: a truncated log source, an
  // unexplained window gap/interruption, or an unreadable/invalid helper
  // spool make every count above partial. Rate-limit rejections and
  // no-traffic windows are deliberately NOT incompleteness — they are
  // expected findings a diagnostic run reports, not missing evidence.
  const problems = [];
  if (evidence.logsComplete !== true) problems.push(BUDGET_PROBLEMS.INCOMPLETE_LOGS);
  if (coverageStatus !== "complete") {
    problems.push(
      coverageStatus === "gap"
        ? BUDGET_PROBLEMS.WINDOW_GAP
        : coverageStatus === "interrupted"
          ? BUDGET_PROBLEMS.WINDOW_INTERRUPTED
          : coverageStatus === "duplicate"
            ? BUDGET_PROBLEMS.WINDOW_DUPLICATE
            : coverageStatus === "invalid"
              ? BUDGET_PROBLEMS.WINDOW_INVALID
              : BUDGET_PROBLEMS.WINDOW_SKIPPED,
    );
  }
  if (helperReport?.state === "irregular" || helperReport?.state === "unreadable") {
    problems.push(BUDGET_PROBLEMS.HELPER_INCOMPLETE);
  }
  if ((helperReport?.invalid ?? 0) > 0) problems.push(BUDGET_PROBLEMS.HELPER_INVALID);
  if ((scan?.malformedRecords ?? 0) > 0) problems.push(BUDGET_PROBLEMS.MALFORMED_RECORDS);

  if (mode === "default-budget") {
    // the deliberately reduced diagnostic budget is outside the acceptance
    // requirement: report everything, enforce nothing here — but a partial
    // evidence set must never masquerade as a clean report
    out.emit(
      "budget-verdict",
      "REPORTED",
      `reason=${q("diagnostic-mode")}`,
      `complete=${q(String(problems.length === 0))}`,
      ...(problems.length > 0 ? [`problems=${q(problems.join(","))}`] : []),
    );
    return { verdict: "REPORTED", reason: "diagnostic-mode" };
  }

  if (coverageStatus === "complete") {
    for (const name of expectedWindows) {
      if ((scan?.traffic.get(name) ?? 0) < 1) {
        problems.push(BUDGET_PROBLEMS.NO_TRAFFIC);
        break;
      }
    }
  }
  if ((scan?.completions429 ?? 0) > 0) problems.push(BUDGET_PROBLEMS.SERVER_429);
  if ((scan?.rejections429 ?? 0) > 0) problems.push(BUDGET_PROBLEMS.SERVER_REJECTIONS);
  if (helper429s.length > 0) problems.push(BUDGET_PROBLEMS.HELPER_429);
  if (problems.length === 0) {
    out.emit("budget-verdict", "PASS");
    return { verdict: "PASS", reason: null, coverageStatus };
  }
  out.emit("budget-verdict", "REJECTED", `reason=${q(problems[0])}`);
  return { verdict: "REJECTED", reason: problems[0], coverageStatus };
}

function budgetRecordFields(entry, incomingRequests) {
  // method/url join from the same-reqId incoming record; a missing join
  // prints none, never a wrong join
  const statusCode = entry.statusCode !== null ? entry.statusCode : entry.errStatusCode;
  const incoming = entry.reqId !== null ? incomingRequests?.get(entry.reqId) : undefined;
  return [
    `reqId=${q(entry.reqId ?? "none")}`,
    `time=${q(entry.time ?? "none")}`,
    `method=${q(incoming?.method ?? "none")}`,
    `url=${q(incoming?.url ?? "none")}`,
    `statusCode=${q(statusCode === null ? "none" : String(statusCode))}`,
    `msg=${q(entry.msg ?? "none")}`,
  ];
}

function limiterFields(limiter) {
  if (!limiter) return [];
  return ["limit", "remaining", "reset", "retryAfter"]
    .filter((key) => limiter[key] !== null)
    .map((key) => `limiter${key[0].toUpperCase()}${key.slice(1)}=${q(String(limiter[key]))}`);
}

/**
 * The url field is reduced to its path: for values with a scheme or a
 * protocol-relative `//authority`, only the path after the authority
 * survives, and query and fragment are always stripped.
 */
function urlPathOnly(value) {
  let rest = String(value);
  const scheme = rest.match(/^[a-z][a-z0-9+.-]*:\/\//i);
  if (scheme) rest = rest.slice(scheme[0].length);
  if (rest.startsWith("//")) {
    rest = rest.slice(2);
    const slash = rest.indexOf("/");
    rest = slash === -1 ? "/" : rest.slice(slash);
  } else if (scheme) {
    const slash = rest.indexOf("/");
    rest = slash === -1 ? "/" : rest.slice(slash);
  }
  const cut = rest.search(/[?#]/);
  if (cut !== -1) rest = rest.slice(0, cut);
  return rest.slice(0, 200) || "/";
}

async function runFinalize(ctx) {
  const { out, flags, env, recordDir, now, capture } = ctx;

  // record-dir hygiene first: nothing in the record directory is read until
  // an open that refuses to follow symlinks and an fstat confirm regular
  // files; the record's own state is kept apart because a present but
  // unparsable record is fail-closed evidence, never "no record"
  const recordFile = readRecordDirFile(recordPaths(recordDir).record, {
    maxBytes: RECORD_FILE_CAP_BYTES,
  });
  const spoolFileState = recordFileKind(recordDir, EVENTS_FILE);
  const statusFileState = recordFileKind(recordDir, CAPTURE_STATUS_FILE);
  const recordProblems = [];
  let record = null;
  if (recordFile.state === "irregular") recordProblems.push("record-not-regular");
  else if (recordFile.state !== "absent") {
    const parsed = parseJsonObject(recordFile.text ?? "");
    if (parsed === null) recordProblems.push("record-unreadable");
    else record = parsed;
  }

  const rawMode =
    typeof flags["--mode"] === "string" ? flags["--mode"] : (env.COMPOSE_E2E_MODE ?? "");
  // GitHub expression comparison trims and lowercases before comparing, so
  // "Matrix" and "finalizer-self-test " behave exactly as the workflow
  // conditions do
  const mode = rawMode.trim().toLowerCase();
  if (
    mode !== "" &&
    mode !== "matrix" &&
    mode !== "default-budget" &&
    mode !== "finalizer-self-test" &&
    mode !== "sustained-load"
  ) {
    out.emit("usage-error", "unknown-mode");
    // a boot may already be running: tear the stack down before the
    // fixed-message exit, never leave it behind on a bad mode
    if (record?.bootAttempted === true) {
      const cleanup = await composeDown(ctx);
      record.cleanupStatus = cleanup.status;
      writeRecordQuiet(recordDir, record);
      out.emit(
        "cleanup-status",
        cleanup.status,
        ...(cleanup.detail ? [`detail=${q(cleanup.detail)}`] : []),
      );
    }
    return { exitCode: 2, lines: out.lines };
  }
  if (mode === "finalizer-self-test") return runSelfTest(ctx);

  const startedAtMs = Date.now();
  const remainingEvidenceMs = () => Math.max(0, EVIDENCE_DEADLINE_MS - (Date.now() - startedAtMs));
  // one shared evidence deadline: a command starts only when at least one
  // second of it remains, capped by both its own budget and the remainder
  const evidenceDeadline = (capMs) => {
    const remaining = remainingEvidenceMs();
    return remaining >= EVIDENCE_MIN_REMAIN_MS ? Math.min(capMs, remaining) : null;
  };

  // re-validate what the record claims before any of it is trusted
  if (spoolFileState === "irregular") recordProblems.push("spool-not-regular");
  if (statusFileState === "irregular") recordProblems.push("capture-status-not-regular");
  const service =
    record && typeof record.service === "string" && SERVICE_PATTERN.test(record.service)
      ? record.service
      : null;
  if (record && service === null) recordProblems.push("bad-record-service");
  // a malformed project value must never silently drop every discovery row,
  // so it fails closed here and the filter below falls back to no project
  const projectUsable =
    record === null || record.project === null || typeof record.project === "string";
  if (!projectUsable) recordProblems.push("bad-record-project");
  if (record && !isIsoUtc(record.observationStartUtc)) recordProblems.push("bad-observation-start");
  const observationStartUtc = isIsoUtc(record?.observationStartUtc)
    ? record.observationStartUtc
    : "";

  // the helper-failure spool is read before the log scan so the scan can
  // join helper request ids against server records in the same pass
  const helperReport = readHelperFailures(recordDir);
  const interestingReqIds = new Set(
    helperReport.failures.filter((f) => f.requestId !== null).map((f) => f.requestId),
  );
  const windowRanges = validExpectedWindowRanges(
    parseRecordWindows(record).windows,
    expectedWindowsForMode(mode),
  );

  const evidence = {
    psRows: null,
    inspects: new Map(),
    inspectFailed: false,
    captureClose: null,
    captureStatus: null,
    liveEvents: null,
    liveEventsIncomplete: false,
    replayEvents: [],
    replayFailed: false,
    logsFailed: false,
    logScan: null,
    logsComplete: false,
  };

  let analysis;
  let abnormal;
  let budget = null;
  let loadVerdict = null;
  let cleanupStatus = "failed";
  let cleanupDetail = "";

  try {
    out.emit("record", `found=${q(String(record !== null))}`);
    const workloadCutoffUtc = now();
    out.emit("workload-cutoff", `utc=${q(workloadCutoffUtc)}`);
    if (record) {
      record.workloadCutoffUtc = workloadCutoffUtc;
      writeRecordQuiet(recordDir, record);
    }

    // whatever the record holds is printed first, so it survives daemon loss
    emitBootCheckpoint(out, record?.boot ?? null);

    // 1. final service table
    {
      const deadline = evidenceDeadline(15000);
      if (deadline === null) {
        out.emit("evidence-error", `section=${q("ps")}`, `code=${q("skipped-deadline")}`);
      } else {
        const ps = await runCommand(
          ctx,
          ["docker", "compose", "ps", "--all", "--no-trunc", "--format", "json"],
          { deadlineMs: deadline, maxBytes: 2 * 1024 * 1024 },
        );
        if (ps.ok && ps.result.overflow !== true) {
          evidence.psRows = parseComposeJson(ps.result.stdout);
          out.emit("ps-count", `count=${q(String(evidence.psRows.length))}`);
          for (const row of evidence.psRows.slice(0, 20)) {
            out.emit(
              "ps",
              `project=${q(row.Project ?? "none")}`,
              `service=${q(row.Service ?? "none")}`,
              `id=${q(row.ID ?? "none")}`,
              `name=${q(row.Name ?? "none")}`,
              `state=${q(row.State ?? "none")}`,
              `health=${q(typeof row.Health === "string" ? row.Health : "none")}`,
              `exitCode=${q(String(Number.isInteger(row.ExitCode) ? row.ExitCode : "none"))}`,
            );
          }
          if (evidence.psRows.length > 20) {
            out.emit("ps-omitted", `count=${q(String(evidence.psRows.length - 20))}`);
          }
        } else {
          out.emit("evidence-error", `section=${q("ps")}`, `code=${q(ps.failCode)}`);
        }
      }
    }

    // 2. per-container inspect facts
    const knownIds = [];
    const pushKnown = (id) => {
      if (isFullId(id) && !knownIds.includes(id)) knownIds.push(id);
    };
    pushKnown(record?.boot?.id);
    if (evidence.psRows && service) {
      for (const row of evidence.psRows) {
        if (row.Service === service) pushKnown(row.ID);
      }
    }
    for (const id of knownIds) {
      const deadline = evidenceDeadline(10000);
      if (deadline === null) {
        const discovered = evidence.psRows?.some((row) => row.ID === id) ?? false;
        if (discovered) evidence.inspectFailed = true;
        out.emit(
          "evidence-error",
          `section=${q("inspect")}`,
          `id=${q(id)}`,
          `code=${q("skipped-deadline")}`,
        );
        continue;
      }
      const { inspect, failCode } = await inspectContainer(ctx, id, deadline);
      if (inspect) {
        evidence.inspects.set(id, inspect);
        emitInspectLine(out, inspect);
      } else {
        // a failing inspect of the gone boot id is exactly the changed-id
        // signal, not an evidence command failure; only failures of
        // containers still listed by ps poison the evidence set
        const discovered = evidence.psRows?.some((row) => row.ID === id) ?? false;
        if (discovered) evidence.inspectFailed = true;
        out.emit("evidence-error", `section=${q("inspect")}`, `id=${q(id)}`, `code=${q(failCode)}`);
      }
    }

    // 3. API logs through the workload cutoff
    if (observationStartUtc && service !== null) {
      const deadline = evidenceDeadline(30000);
      if (deadline === null) {
        evidence.logsFailed = true;
        out.emit("evidence-error", `section=${q("logs")}`, `code=${q("skipped-deadline")}`);
      } else {
        const logs = await runCommand(
          ctx,
          [
            "docker",
            "compose",
            "logs",
            "--no-color",
            "--no-log-prefix",
            "--timestamps",
            "--since",
            observationStartUtc,
            "--until",
            workloadCutoffUtc,
            "--",
            service,
          ],
          { deadlineMs: deadline, maxBytes: LOG_CAP_BYTES },
        );
        if (logs.ok) {
          const logText = String(logs.result?.stdout ?? "");
          evidence.logsComplete = logs.result?.overflow !== true && logs.result?.timedOut !== true;
          evidence.logScan = scanLogText(logText, { windowRanges, interestingReqIds });
          emitLogAnalysis(
            out,
            evidence.logScan,
            service,
            Buffer.byteLength(logText),
            logs.result?.overflow === true || logs.result?.timedOut === true,
          );
        } else {
          evidence.logsFailed = true;
          out.emit("evidence-error", `section=${q("logs")}`, `code=${q(logs.failCode)}`);
        }
      }
    } else {
      out.emit(
        "logs",
        "skipped",
        `reason=${q(observationStartUtc ? "bad-record-service" : "missing-observation-start")}`,
      );
    }

    // 4. close the capture, fix the lifecycle cutoff, read the spool, then
    // corroborate with a bounded event replay
    if (record) {
      try {
        evidence.captureClose = await capture.stop(record.capturePid, {
          recordDir,
          boundMs: CAPTURE_STOP_DRAIN_MS,
        });
        out.emit(
          "capture-close",
          `ok=${q(String(evidence.captureClose?.ok === true))}`,
          `wasRunning=${q(String(evidence.captureClose?.wasRunning === true))}`,
        );
      } catch (err) {
        evidence.captureClose = { ok: false, wasRunning: false };
        out.emit("capture-close", `ok=${q("false")}`, `code=${q(errorCode(err))}`);
      }
      const lifecycleCutoffUtc = now();
      out.emit("lifecycle-cutoff", `utc=${q(lifecycleCutoffUtc)}`);
      record.lifecycleCutoffUtc = lifecycleCutoffUtc;
      writeRecordQuiet(recordDir, record);

      evidence.captureStatus =
        statusFileState === "irregular" ? null : readCaptureStatus(recordDir);
      evidence.liveEvents = spoolFileState === "irregular" ? null : readEventsFile(recordDir);
      evidence.liveEventsIncomplete = evidence.liveEvents === null;
      if (evidence.liveEventsIncomplete) {
        out.emit("evidence-error", `section=${q("capture-file")}`, `code=${q("unreadable")}`);
      }

      if (observationStartUtc) {
        for (const id of knownIds) {
          const deadline = evidenceDeadline(20000);
          if (deadline === null) {
            evidence.replayFailed = true;
            out.emit(
              "evidence-error",
              `section=${q("events-replay")}`,
              `code=${q("skipped-deadline")}`,
            );
            continue;
          }
          const replay = await runCommand(
            ctx,
            [
              "docker",
              "events",
              "--since",
              observationStartUtc,
              "--until",
              lifecycleCutoffUtc,
              "--filter",
              `container=${id}`,
              "--format",
              "{{json .}}",
            ],
            { deadlineMs: deadline, maxBytes: 2 * 1024 * 1024 },
          );
          if (replay.ok && replay.result.overflow !== true) {
            evidence.replayEvents.push(...parseJsonLines(replay.result.stdout));
          } else {
            evidence.replayFailed = true;
            out.emit(
              "evidence-error",
              `section=${q("events-replay")}`,
              `code=${q(replay.failCode)}`,
            );
          }
        }
      } else {
        out.emit("event-window", `observation-start=${q("missing")}`);
      }
      emitEvents(
        out,
        { liveEvents: evidence.liveEvents ?? [], replayEvents: evidence.replayEvents },
        knownIds,
      );
    } else {
      out.emit(
        "capture-close",
        `ok=${q("false")}`,
        `wasRunning=${q("false")}`,
        `reason=${q("no-record")}`,
      );
      out.emit("event-window", `observation-start=${q("missing")}`);
    }

    // 5. final inspect pass over the known ids: the freshest facts decide the
    // verdict, so a restart or OOM during the workload window is still seen
    for (const id of knownIds) {
      const deadline = evidenceDeadline(10000);
      if (deadline === null) {
        const discovered = evidence.psRows?.some((row) => row.ID === id) ?? false;
        if (discovered) evidence.inspectFailed = true;
        out.emit(
          "evidence-error",
          `section=${q("final-inspect")}`,
          `id=${q(id)}`,
          `code=${q("skipped-deadline")}`,
        );
        continue;
      }
      const { inspect, failCode } = await inspectContainer(ctx, id, deadline);
      if (inspect) {
        evidence.inspects.set(id, inspect);
        emitInspectLine(out, inspect);
      } else {
        // a failing final inspect of a gone container is exactly the
        // changed-id signal, not an evidence command failure; only failures
        // of containers still listed by ps poison the evidence set
        const discovered = evidence.psRows?.some((row) => row.ID === id) ?? false;
        if (discovered) evidence.inspectFailed = true;
        out.emit(
          "evidence-error",
          `section=${q("final-inspect")}`,
          `id=${q(id)}`,
          `code=${q(failCode)}`,
        );
      }
    }

    // 6. verdict (computed from the latest inspect values), then the
    // separate abnormal-state fact. The request-budget gate emits its
    // evidence and its own verdict line before the stability verdict, so a
    // reviewer reads the full request-window story first.
    analysis = analyzeEvidence({ record, evidence, service, knownIds, recordProblems });
    abnormal = analyzeAbnormalFinalState({ record, evidence });
    budget = emitBudgetSection(out, {
      record,
      evidence,
      helperReport,
      mode,
      analysis,
      observationStartUtc,
      workloadCutoffUtc,
    });

    // sustained-load only; these lines sit between budget and stability
    if (mode === "sustained-load") {
      const bootInspect = record?.boot?.id ? (evidence.inspects.get(record.boot.id) ?? null) : null;
      const bootId = isFullId(record?.boot?.id) ? record.boot.id : null;
      const memory = emitMemorySection(out, recordDir, bootInspect, bootId, record);
      const loadWindow = parseRecordWindows(record).windows.find(
        (w) => w.name === "load" && w.startUtc !== null && w.endUtc !== null,
      );
      const loadResult = readLoadResult(
        recordDir,
        loadWindow ? { startUtc: loadWindow.startUtc, endUtc: loadWindow.endUtc } : null,
      );
      const loadWindows = parseRecordWindows(record).windows.filter((w) => w.name === "load");
      // the load verdict reads the first failing fact in a fixed order —
      // window coverage, the load exit (a wrapper deadline kill is a
      // confirmed nonzero; a missing exit or an external signal is
      // unconfirmed), the driver's completion record and provenance,
      // stability, budget, a spool problem, then missing phases
      let loadReason = null;
      if (budget.coverageStatus !== undefined && budget.coverageStatus !== "complete") {
        loadReason = `window-load-${budget.coverageStatus}`;
      } else if (loadWindows.some((w) => w.timeout === true)) {
        loadReason = "load-exit-nonzero";
      } else if (loadWindows.some((w) => w.signal !== null || w.exitCode === null)) {
        loadReason = "load-exit-unconfirmed";
      } else if (loadWindows.some((w) => Number.isInteger(w.exitCode) && w.exitCode !== 0)) {
        loadReason = "load-exit-nonzero";
      } else if (loadResult.state === "absent") {
        loadReason = "result-missing";
      } else if (loadResult.state === "unreadable" || loadResult.state === "unparsable") {
        loadReason = "result-unreadable";
      } else if (loadResult.state === "invalid") {
        loadReason = "result-invalid";
      } else if (loadResult.pass !== true) {
        loadReason = "result-incomplete";
      } else if (loadResult.stale) {
        loadReason = "result-stale";
      } else if (analysis.verdict !== VERDICTS.PASS) {
        loadReason = `stability-${analysis.verdict}`;
      } else if (budget.verdict !== "PASS") {
        loadReason = `budget-${budget.verdict}`;
      } else if (memory.problems.unreadable) {
        loadReason = "spool-unreadable";
      } else if (memory.problems.overflow) {
        loadReason = "spool-overflow";
      } else if (memory.problems.writeFailed) {
        loadReason = "spool-write-failed";
      } else if (memory.problems.invalid) {
        loadReason = "spool-invalid";
      } else if (memory.missing.length > 0) {
        loadReason = `memory-${memory.missing[0]}-missing`;
      }
      loadVerdict = loadReason === null ? "PASS" : "REJECTED";
      out.emit(
        "load-verdict",
        loadVerdict,
        ...(loadReason !== null ? [`reason=${q(loadReason)}`] : []),
      );
    }

    for (const trigger of analysis.unstableTriggers) {
      out.emit("restart-evidence", `kind=${q(trigger.kind)}`, ...trigger.detailParts);
    }
    out.emit(
      "verdict",
      analysis.verdict,
      ...(analysis.reason ? [`reason=${q(analysis.reason)}`] : []),
    );

    out.emit(
      "abnormal-final-state",
      String(abnormal.state === true),
      ...(abnormal.detail ? [`detail=${q(abnormal.detail)}`] : []),
    );

    if (record) {
      record.verdict = analysis.verdict;
      record.abnormalFinalState = abnormal.state === "unknown" ? null : abnormal.state === true;
      record.budgetVerdict = budget.verdict;
      if (loadVerdict !== null) record.loadVerdict = loadVerdict;
      writeRecordQuiet(recordDir, record);
    }
  } catch (err) {
    // nothing above may prevent a verdict: fail closed, then still clean up
    out.emit("internal-error", `code=${q(errorCode(err))}`);
    analysis = { verdict: VERDICTS.INCONCLUSIVE, reason: "internal-error", unstableTriggers: [] };
    abnormal = { state: "unknown", detail: null };
    out.emit("verdict", analysis.verdict, `reason=${q(analysis.reason)}`);
    out.emit("abnormal-final-state", "unknown");
    if (record) {
      record.verdict = analysis.verdict;
      writeRecordQuiet(recordDir, record);
    }
  } finally {
    // cleanup always runs, last, reported separately from the verdict
    const cleanup = await composeDown(ctx);
    cleanupStatus = cleanup.status;
    cleanupDetail = cleanup.detail;
    if (record) {
      record.cleanupStatus = cleanupStatus;
      writeRecordQuiet(recordDir, record);
    }
    out.emit(
      "cleanup-status",
      cleanupStatus,
      ...(cleanupDetail ? [`detail=${q(cleanupDetail)}`] : []),
    );
  }

  const separateFailure = abnormal.state === true || cleanupStatus === "failed";
  const passable =
    analysis.verdict === VERDICTS.PASS || analysis.verdict === VERDICTS.NOT_ATTEMPTED;
  const budgetOk =
    budget !== null &&
    (budget.verdict === "PASS" ||
      budget.verdict === "REPORTED" ||
      budget.verdict === "not-applicable");
  // a non-PASS load verdict fails the sustained probe; other modes: no-op
  const loadOk = mode !== "sustained-load" || loadVerdict === "PASS";
  const exitCode = passable && !separateFailure && budgetOk && loadOk ? 0 : 1;
  return { exitCode, lines: out.lines };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

async function main() {
  const [phase = "", ...rest] = process.argv.slice(2);
  const { exitCode } = await runPhase(phase, rest, {});
  process.exitCode = exitCode;
}

const invokedDirectly = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (invokedDirectly) {
  main().catch(() => {
    try {
      writeSync(1, `${PREFIX}internal-error\n`);
    } catch {}
    process.exitCode = 1;
  });
}
