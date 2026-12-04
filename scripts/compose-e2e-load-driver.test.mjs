import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HARD_CAP_MS,
  REQUEST_DEADLINE_MS,
  SPOOL_ENV_NAME,
  SLOT_INTERVAL_MS,
  TOTAL_SLOTS,
  runLoadDriver,
} from "./compose-e2e-load-driver.mjs";

/**
 * Behavior tests for the sustained-load driver: admission and miss
 * accounting under a deterministic fake clock, per-request deadlines
 * through the body read, failure classification, the schema-1 spool
 * records, output truncation, the verdict order and the CLI contract.
 * No network, no real timers, no Docker: every run is driven by fake
 * clock fixtures that fire due timers in time order.
 */

const PREFIX = "load-driver ";
const FAKE_UTC = "2026-03-01T12:00:00.000Z";

// ---------------------------------------------------------------------------
// deterministic fake clock: fires timers due at or before a target in
// (time, registration) order and pumps microtasks between callbacks so the
// driver's await chain can register its next timer
// ---------------------------------------------------------------------------

function createFakeClock() {
  let nowMs = 0;
  let nextId = 0;
  const timers = new Map();
  const setTimeout = (fn, delay = 0) => {
    const id = (nextId += 1);
    timers.set(id, { at: nowMs + Math.max(delay, 0), fn });
    return id;
  };
  const clearTimeout = (id) => {
    timers.delete(id);
  };
  const pump = async () => {
    await pumpMicrotasks();
  };
  const advanceTo = async (target) => {
    for (;;) {
      const due = Array.from(timers.entries())
        .map(([id, timer]) => ({ id, ...timer }))
        .filter((timer) => timer.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      if (due.length === 0) {
        nowMs = Math.max(nowMs, target);
        return;
      }
      const timer = due[0];
      timers.delete(timer.id);
      nowMs = Math.max(nowMs, timer.at);
      timer.fn();
      await pump();
    }
  };
  return { now: () => nowMs, setTimeout, clearTimeout, advanceTo };
}

// ---------------------------------------------------------------------------
// fake request fixtures: each admitted slot gets a scripted response
// lifecycle scheduled on the fake clock (headers, body chunks, end or
// error), or no response at all
// ---------------------------------------------------------------------------

const errWithCode = (code) => Object.assign(new Error("fixture failure"), { code });

const pumpMicrotasks = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

function cleanScript(body = Buffer.alloc(10)) {
  return { status: 200, headersAt: 0, endAt: 0, bodyChunks: [body] };
}

function createFakeRequests(clock, plan) {
  const created = [];
  const responses = [];
  const scriptFor = (slot) => plan(slot) ?? cleanScript();
  const request = (options, callback) => {
    const slot = created.length;
    const req = {
      slot,
      dispatchedAt: clock.now(),
      options,
      destroyed: false,
      destroyedAt: null,
      destroyError: undefined,
      listeners: {},
      on(name, fn) {
        (req.listeners[name] ??= []).push(fn);
        return req;
      },
      emitTo(name, ...args) {
        // iterate a copy: a listener may attach listeners while it runs
        for (const fn of Array.from(req.listeners[name] ?? [])) fn(...args);
      },
      destroy(err) {
        if (req.destroyed) return;
        req.destroyed = true;
        req.destroyedAt = clock.now();
        req.destroyError = err;
        clock.setTimeout(() => req.emitTo("error", err), 0);
      },
      end() {
        const script = scriptFor(slot);
        if (script.requestErrorAt !== undefined) {
          clock.setTimeout(
            () => req.emitTo("error", errWithCode(script.errorCode)),
            script.requestErrorAt,
          );
        }
        if (script.status === undefined) return;
        clock.setTimeout(() => {
          if (req.destroyed) return;
          const res = {
            statusCode: script.status,
            // the real API always answers json; scripts override to abuse it
            headers: { "content-type": "application/json", ...script.headers },
            destroyed: false,
            listeners: {},
            on(name, fn) {
              (res.listeners[name] ??= []).push(fn);
              return res;
            },
            emitTo(name, ...args) {
              for (const fn of Array.from(res.listeners[name] ?? [])) fn(...args);
            },
            resume() {},
            destroy(err) {
              if (res.destroyed) return;
              res.destroyed = true;
              clock.setTimeout(() => res.emitTo("error", err), 0);
            },
          };
          responses.push(res);
          callback(res);
          for (const chunk of script.bodyChunks ?? []) {
            clock.setTimeout(() => {
              if (!res.destroyed) res.emitTo("data", chunk);
            }, 0);
          }
          if (script.endAt !== undefined) {
            clock.setTimeout(
              () => {
                if (res.destroyed) return;
                res.emitTo("end");
                res.emitTo("close");
              },
              script.endAt - (script.headersAt ?? 0),
            );
          }
          if (script.errorAt !== undefined) {
            clock.setTimeout(
              () => {
                if (res.destroyed) return;
                res.emitTo("error", errWithCode(script.errorCode));
              },
              script.errorAt - (script.headersAt ?? 0),
            );
          }
          if (script.closeAt !== undefined) {
            clock.setTimeout(
              () => {
                if (res.destroyed) return;
                res.emitTo("close");
              },
              script.closeAt - (script.headersAt ?? 0),
            );
          }
        }, script.headersAt ?? 0);
      },
    };
    created.push(req);
    return req;
  };
  return { request, created, responses };
}

async function drive(clock, overrides = {}) {
  if (!overrides.request) throw new Error("a fake request fixture is required");
  const lines = [];
  let done = false;
  const promise = runLoadDriver({
    now: clock.now,
    setTimeout: overrides.setTimeout ?? clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    request: overrides.request,
    sink: (line) => lines.push(line),
    utcNow: overrides.utcNow,
  }).then((result) => {
    done = true;
    return result;
  });
  // the driver's first wait resolves synchronously (slot 0 is due at the
  // start), so its continuation must run before the clock can move at all
  await pumpMicrotasks();
  for (let i = 0; i < 50 && !done; i += 1) {
    await clock.advanceTo(Number.MAX_SAFE_INTEGER);
    await pumpMicrotasks();
  }
  if (!done) throw new Error("the load driver did not settle under the fake clock");
  return { result: await promise, lines };
}

// ---------------------------------------------------------------------------
// frozen monotonic clock (constant now, waits resolved on microtasks) and
// synchronous request fixtures: every dispatch and settle lands on the
// start instant, which is the only way the start-to-last-settle elapsed can
// be zero in a completed run
// ---------------------------------------------------------------------------

function createSyncRequests() {
  const slots = [];
  const request = (options, callback) => {
    const slot = slots.length;
    slots.push(slot);
    const listeners = {};
    const res = {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      on(name, fn) {
        (listeners[name] ??= []).push(fn);
        return res;
      },
      resume() {},
      destroy() {},
    };
    const req = {
      on() {
        return req;
      },
      end() {
        callback(res);
        for (const fn of listeners.data ?? []) fn(Buffer.alloc(2));
        for (const fn of listeners.end ?? []) fn();
        for (const fn of listeners.close ?? []) fn();
      },
      destroy() {},
    };
    return req;
  };
  return { request, slots };
}

async function driveFrozen(overrides = {}) {
  const lines = [];
  let done = false;
  const promise = runLoadDriver({
    now: () => 0,
    setTimeout: (fn) => {
      queueMicrotask(fn);
      return 0;
    },
    clearTimeout: () => {},
    sink: (line) => lines.push(line),
    ...overrides,
  }).then((result) => {
    done = true;
    return result;
  });
  for (let i = 0; i < 5000 && !done; i += 1) await pumpMicrotasks();
  if (!done) throw new Error("the load driver did not settle on the frozen clock");
  return { result: await promise, lines };
}

// ---------------------------------------------------------------------------
// output-line helpers
// ---------------------------------------------------------------------------

function linesOf(lines, kind) {
  return lines.filter((line) => line === PREFIX + kind || line.startsWith(`${PREFIX}${kind} `));
}

function fieldsOf(line) {
  const map = {};
  for (const match of line.matchAll(/([A-Za-z][A-Za-z0-9]*)=("[^"]*")/g)) {
    map[match[1]] = match[2].slice(1, -1);
  }
  return map;
}

function summaryOf(lines) {
  return fieldsOf(linesOf(lines, "summary")[0]);
}

function verdictLine(lines) {
  return lines.at(-1);
}

function expectSlotIdentities(summary) {
  const n = (key) => Number(summary[key]);
  // offered counts only slots presented to the concurrency gate: late slots
  // are never offered, so offered + late always reconstructs the slot total
  expect(n("offered")).toBe(n("admitted") + n("blocked"));
  expect(n("offered") + n("late")).toBe(TOTAL_SLOTS);
  expect(n("misses")).toBe(n("blocked") + n("late"));
}

// ---------------------------------------------------------------------------
// spool environment
// ---------------------------------------------------------------------------

const tempDirs = [];
const savedSpoolValues = [];

function tmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "load-driver-test-"));
  tempDirs.push(dir);
  return dir;
}

function spoolFile() {
  return path.join(tmpDir(), "helper-failures.ndjson");
}

function readSpoolRecords(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  savedSpoolValues.push(process.env[SPOOL_ENV_NAME]);
  delete process.env[SPOOL_ENV_NAME];
});

afterEach(() => {
  const saved = savedSpoolValues.pop();
  if (saved === undefined) delete process.env[SPOOL_ENV_NAME];
  else process.env[SPOOL_ENV_NAME] = saved;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scheduling and admission", () => {
  test("completes every offered slot cleanly and passes when all responses are instant", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(10)));

    const { result, lines } = await drive(clock, { request });

    expect(created).toHaveLength(TOTAL_SLOTS);
    const summary = summaryOf(lines);
    expect(summary).toEqual(
      expect.objectContaining({
        offered: "1200",
        admitted: "1200",
        completed: "1200",
        misses: "0",
        blocked: "0",
        late: "0",
        nonOk: "0",
        transportFailures: "0",
        bodyTransferFailures: "0",
        bodyMismatches: "0",
        deadlines: "0",
        totalBytes: "12000",
        completedPerSecWindow: "10",
      }),
    );
    expectSlotIdentities(summary);
    expect(result.exitCode).toBe(0);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict PASS`);
    const progress = linesOf(lines, "progress");
    expect(progress).toHaveLength(12);
    expect(progress[0]).toContain(`elapsedSec="10"`);
    expect(progress.at(-1)).toContain(`elapsedSec="120"`);
  });

  test("sends every request to the fixed loopback units path over a keep-alive agent", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(2)));

    const { result } = await drive(clock, { request });

    expect(result.exitCode).toBe(0);
    expect(created[0].options).toEqual(
      expect.objectContaining({
        method: "GET",
        hostname: "127.0.0.1",
        port: 3000,
        path: "/units",
        headers: { accept: "application/json", "accept-encoding": "identity" },
      }),
    );
    expect(created[0].options.agent.options.keepAlive).toBe(true);
    expect(created[0].options.agent.options.maxSockets).toBe(4);
  });

  test("blocks further slots while four requests are in flight and counts them as misses", async () => {
    // one-second responses hold all four admission slots busy across ten
    // consecutive wakes, so four slots are admitted per second and every
    // other slot is blocked exactly once and never re-offered
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => ({
      status: 200,
      headersAt: 0,
      endAt: 1000,
      bodyChunks: [Buffer.alloc(1)],
    }));

    const { result, lines } = await drive(clock, { request });

    const summary = summaryOf(lines);
    expect(summary).toEqual(
      expect.objectContaining({
        offered: "1200",
        admitted: "480",
        completed: "480",
        blocked: "720",
        late: "0",
        misses: "720",
        maxInFlight: "4",
      }),
    );
    expectSlotIdentities(summary);
    expect(created).toHaveLength(480);
    const dispatchTimes = created.map((req) => req.dispatchedAt);
    expect(dispatchTimes.slice(0, 5)).toEqual([0, 100, 200, 300, 1000]);
    for (let i = 1; i < dispatchTimes.length; i += 1) {
      expect(dispatchTimes[i] - dispatchTimes[i - 1]).toBeGreaterThanOrEqual(SLOT_INTERVAL_MS);
    }
    expect(created.every((req) => req.destroyed === false)).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="missed-slots"`);
  });

  test("counts skipped slots as late misses and offers one slot after a late wake", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(4)));
    let lagged = false;
    const setTimeoutLateWake = (fn, delay) => {
      // the first slot-interval wait fires 350 ms late, folding slots 1-3
      // into the wake instead of releasing them
      if (!lagged && delay === SLOT_INTERVAL_MS) {
        lagged = true;
        return clock.setTimeout(fn, delay + 350);
      }
      return clock.setTimeout(fn, delay);
    };

    const { result, lines } = await drive(clock, { request, setTimeout: setTimeoutLateWake });

    const summary = summaryOf(lines);
    expect(summary).toEqual(
      expect.objectContaining({
        offered: "1197",
        admitted: "1197",
        completed: "1197",
        misses: "3",
        late: "3",
        blocked: "0",
      }),
    );
    expectSlotIdentities(summary);
    expect(created).toHaveLength(1197);
    const dispatchTimes = created.map((req) => req.dispatchedAt);
    expect(dispatchTimes[0]).toBe(0);
    expect(dispatchTimes[1]).toBe(450);
    expect(dispatchTimes.filter((at) => at > 0 && at < 450)).toHaveLength(0);
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="missed-slots"`);
  });

  test("never dispatches the last slot when its wake lands past the offer window", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(4)));
    let slotWaits = 0;
    const setTimeoutStallLastWake = (fn, delay) => {
      // the slot-1199 wake fires 150 ms late, past the 120 s window close:
      // slot 1199 becomes a late miss instead of a late dispatch
      if (delay === SLOT_INTERVAL_MS) {
        slotWaits += 1;
        if (slotWaits === TOTAL_SLOTS - 1) return clock.setTimeout(fn, delay + 150);
      }
      return clock.setTimeout(fn, delay);
    };

    const { result, lines } = await drive(clock, { request, setTimeout: setTimeoutStallLastWake });

    const summary = summaryOf(lines);
    expect(summary).toEqual(
      expect.objectContaining({
        offered: "1199",
        admitted: "1199",
        completed: "1199",
        late: "1",
        blocked: "0",
      }),
    );
    expectSlotIdentities(summary);
    expect(created).toHaveLength(1199);
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="missed-slots"`);
  });

  test("dispatches slot 1199 when its wake lands inside the offer window", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(4)));
    let slotWaits = 0;
    const setTimeoutStallLastWake = (fn, delay) => {
      // the slot-1199 wake fires 50 ms late, still inside the 120 s window:
      // the slot dispatches on time and every boundary still reports
      if (delay === SLOT_INTERVAL_MS) {
        slotWaits += 1;
        if (slotWaits === TOTAL_SLOTS - 1) return clock.setTimeout(fn, delay + 50);
      }
      return clock.setTimeout(fn, delay);
    };

    const { result, lines } = await drive(clock, { request, setTimeout: setTimeoutStallLastWake });

    const summary = summaryOf(lines);
    expect(summary).toEqual(
      expect.objectContaining({
        offered: "1200",
        admitted: "1200",
        completed: "1200",
        late: "0",
      }),
    );
    expectSlotIdentities(summary);
    expect(created).toHaveLength(1200);
    expect(linesOf(lines, "progress")).toHaveLength(12);
    expect(result.exitCode).toBe(0);
  });

  test("reports nearest-rank latency over completed requests only", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) => ({
      status: 200,
      headersAt: 0,
      endAt: slot % 10 === 9 ? 100 : 10,
      bodyChunks: [Buffer.alloc(1)],
    }));

    const { result, lines } = await drive(clock, { request });

    // 1080 completions at 10 ms then 120 at 100 ms: nearest-rank p50 lands
    // inside the tens, p95 inside the hundreds
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        completed: "1200",
        latencyP50Ms: "10",
        latencyP95Ms: "100",
        latencyMaxMs: "100",
      }),
    );
    expect(result.exitCode).toBe(0);
  });
});

describe("deadlines", () => {
  test("destroys a request that never answers at its deadline and never retries it", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, () => ({ status: undefined }));
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    // a never-answering request holds an admission slot for its whole five
    // second deadline, so 96 slots (4 per 5 s across the 120 s window) are
    // ever admitted and every one is destroyed exactly once — no retry
    expect(created).toHaveLength(96);
    expect(created.every((req) => req.destroyed === true)).toBe(true);
    expect(created.every((req) => req.destroyError instanceof Error)).toBe(true);
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        offered: "1200",
        admitted: "96",
        completed: "0",
        blocked: "1104",
        late: "0",
        deadlines: "96",
        transportFailures: "0",
        nonOk: "0",
        maxInFlight: "4",
      }),
    );
    const failureLines = linesOf(lines, "failure");
    expect(failureLines).toHaveLength(20);
    expect(failureLines[0]).toContain(`class="deadline"`);
    expect(failureLines[0]).not.toContain("status=");
    expect(linesOf(lines, "failure-omitted")[0]).toContain(`count="76"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(96);
    expect(records.every((r) => r.class === "connection")).toBe(true);
    expect(records.every((r) => r.code === "DEADLINE" && r.status === null)).toBe(true);
    expect(result.exitCode).toBe(1);
    // the misses dominate the verdict: blocked slots are the first failing
    // condition in the fixed order
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="missed-slots"`);
  });

  test("counts a body that ends after the deadline as a deadline", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? {
            status: 200,
            headersAt: 0,
            endAt: REQUEST_DEADLINE_MS + 1,
            bodyChunks: [Buffer.alloc(2)],
          }
        : cleanScript(Buffer.alloc(2)),
    );
    // slot 0's deadline timer is lost, so its body end at 5,001 ms is the
    // first settle signal: the elapsed rule must classify it as a deadline
    let droppedDeadline = false;
    const setTimeoutLosingDeadline = (fn, delay) => {
      if (!droppedDeadline && delay === REQUEST_DEADLINE_MS) {
        droppedDeadline = true;
        return -1;
      }
      return clock.setTimeout(fn, delay);
    };

    const { result, lines } = await drive(clock, {
      request,
      setTimeout: setTimeoutLosingDeadline,
    });

    expect(created).toHaveLength(1200);
    const failureLine = linesOf(lines, "failure").find((line) => line.includes(`slot="0"`));
    expect(failureLine).toContain(`class="deadline"`);
    expect(failureLine).toContain(`status="200"`);
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        completed: "1199",
        deadlines: "1",
        transportFailures: "0",
      }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="deadlines"`);
  });

  test("counts a stalled body as a deadline and records it as a body transfer in the spool", async () => {
    const clock = createFakeClock();
    const { request, responses } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: 200, headersAt: 0 } : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    expect(responses[0].destroyed).toBe(true);
    const failureLine = linesOf(lines, "failure").find((line) => line.includes(`slot="0"`));
    expect(failureLine).toContain(`class="deadline"`);
    expect(failureLine).toContain(`status="200"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        class: "body-transfer",
        status: 200,
        code: "DEADLINE",
        label: "load-driver",
      }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ completed: "1199", deadlines: "1" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="deadlines"`);
  });

  test("destroys a lost request at the hard cap and still returns a verdict", async () => {
    const clock = createFakeClock();
    const { request, created } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: undefined } : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;
    // the first per-request deadline timer is lost, so only the single hard
    // cap can settle slot 0 and the run must still terminate
    let droppedDeadline = false;
    const setTimeoutLosingDeadline = (fn, delay) => {
      if (!droppedDeadline && delay === REQUEST_DEADLINE_MS) {
        droppedDeadline = true;
        return -1;
      }
      return clock.setTimeout(fn, delay);
    };

    const { result, lines } = await drive(clock, {
      request,
      setTimeout: setTimeoutLosingDeadline,
    });

    expect(created[0].destroyed).toBe(true);
    expect(created[0].destroyedAt).toBe(HARD_CAP_MS);
    expect(created.slice(1).every((req) => req.destroyed === false)).toBe(true);
    // the cap settle counts slot 0 exactly once: the destroy below it must
    // not add a phantom connection failure or a second spool record
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        completed: "1199",
        deadlines: "1",
        transportFailures: "0",
      }),
    );
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({ class: "connection", code: "DEADLINE", status: null }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="deadlines"`);
  });
});

describe("failure classification", () => {
  test("records a 429 with limiter fields and a 500 without them as http failures", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) => {
      if (slot === 0)
        return {
          status: 429,
          headersAt: 0,
          endAt: 0,
          headers: {
            "x-ratelimit-limit": "100",
            "x-ratelimit-remaining": "0",
            "retry-after": "1",
            "x-request-id": "req-1",
          },
        };
      if (slot === 1) return { status: 500, headersAt: 0, endAt: 0 };
      return cleanScript(Buffer.alloc(2));
    });
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLines = linesOf(lines, "failure");
    expect(failureLines).toHaveLength(2);
    expect(failureLines[0]).toContain(`slot="0"`);
    expect(failureLines[0]).toContain(`class="http"`);
    expect(failureLines[0]).toContain(`status="429"`);
    expect(failureLines[0]).toContain(`requestId="req-1"`);
    expect(failureLines[1]).toContain(`slot="1"`);
    expect(failureLines[1]).toContain(`status="500"`);
    expect(failureLines[1]).not.toContain("requestId=");
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(2);
    expect(records[0]).toEqual(
      expect.objectContaining({
        class: "http",
        status: 429,
        requestId: "req-1",
        limiter: { limit: 100, remaining: 0, reset: null, retryAfter: 1 },
      }),
    );
    expect(records[1]).toEqual(
      expect.objectContaining({ class: "http", status: 500, limiter: null }),
    );
    expect(summaryOf(lines)).toEqual(expect.objectContaining({ nonOk: "2", completed: "1198" }));
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
  });

  test("records a refused request as a connection failure with its error code", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { requestErrorAt: 50, errorCode: "ECONNREFUSED" } : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure")[0];
    expect(failureLine).toContain(`class="connection"`);
    expect(failureLine).toContain(`code="ECONNREFUSED"`);
    expect(failureLine).not.toContain("status=");
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        class: "connection",
        status: null,
        code: "ECONNREFUSED",
        requestId: null,
      }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ transportFailures: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="transport-failures"`);
  });

  test("records a mid-body stream error as a body-transfer failure", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? { status: 200, headersAt: 0, errorAt: 50, errorCode: "ECONNRESET" }
        : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure")[0];
    expect(failureLine).toContain(`class="body-transfer"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).toContain(`code="ECONNRESET"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        class: "body-transfer",
        status: 200,
        code: "ECONNRESET",
      }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ bodyTransferFailures: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-transfer-failures"`);
  });

  test("records a request-level socket error after the head as a body-transfer failure", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? { status: 200, headersAt: 0, requestErrorAt: 50, errorCode: "ECONNRESET" }
        : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure")[0];
    expect(failureLine).toContain(`class="body-transfer"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).toContain(`code="ECONNRESET"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({
        class: "body-transfer",
        status: 200,
        code: "ECONNRESET",
      }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        bodyTransferFailures: "1",
        transportFailures: "0",
        completed: "1199",
      }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-transfer-failures"`);
  });

  test("destroys the response of a non-OK answer whose body never finishes", async () => {
    const clock = createFakeClock();
    const { request, responses } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: 500, headersAt: 0 } : cleanScript(Buffer.alloc(2)),
    );

    const { result, lines } = await drive(clock, { request });

    // the run must not wait on the abandoned error body, and the response
    // must be destroyed so it cannot hold the process alive
    expect(responses[0].destroyed).toBe(true);
    expect(summaryOf(lines)).toEqual(expect.objectContaining({ nonOk: "1", completed: "1199" }));
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
  });

  test("counts an empty body as a body mismatch", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? { status: 200, headersAt: 0, endAt: 0, bodyChunks: [] }
        : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure").find((line) => line.includes(`slot="0"`));
    expect(failureLine).toContain(`class="body-mismatch"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).toContain(`bytes="0"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({ class: "body-transfer", code: "BODY_MISMATCH", status: 200 }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ bodyMismatches: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-mismatch"`);
  });

  test("counts a non-json content type as a body mismatch and destroys the response", async () => {
    const clock = createFakeClock();
    const { request, responses } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? {
            status: 200,
            headersAt: 0,
            endAt: 0,
            bodyChunks: [Buffer.alloc(2)],
            headers: { "content-type": "text/html" },
          }
        : cleanScript(Buffer.alloc(2)),
    );

    const { result, lines } = await drive(clock, { request });

    expect(responses[0].destroyed).toBe(true);
    const failureLine = linesOf(lines, "failure").find((line) => line.includes(`slot="0"`));
    expect(failureLine).toContain(`class="body-mismatch"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).toContain(`bytes="0"`);
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ bodyMismatches: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-mismatch"`);
  });

  test("counts a body shorter than the first completed body as a body mismatch", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 1
        ? { status: 200, headersAt: 0, endAt: 0, bodyChunks: [Buffer.alloc(2)] }
        : { status: 200, headersAt: 0, endAt: 0, bodyChunks: [Buffer.alloc(3)] },
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure").find((line) => line.includes(`slot="1"`));
    expect(failureLine).toContain(`class="body-mismatch"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).toContain(`bytes="2"`);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({ class: "body-transfer", code: "BODY_MISMATCH", status: 200 }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ bodyMismatches: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-mismatch"`);
  });

  test("accepts a json content type that carries parameters", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, () => ({
      status: 200,
      headersAt: 0,
      endAt: 0,
      bodyChunks: [Buffer.alloc(2)],
      headers: { "content-type": "application/json; charset=utf-8" },
    }));

    const { result, lines } = await drive(clock, { request });

    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ completed: "1200", bodyMismatches: "0" }),
    );
    expect(result.exitCode).toBe(0);
  });

  test("records a premature close as a body-transfer failure", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: 200, headersAt: 0, closeAt: 50 } : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure")[0];
    expect(failureLine).toContain(`class="body-transfer"`);
    expect(failureLine).toContain(`status="200"`);
    expect(failureLine).not.toContain("code=");
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({ class: "body-transfer", status: 200, code: null }),
    );
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({ bodyTransferFailures: "1", completed: "1199" }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="body-transfer-failures"`);
  });
});

describe("spool records", () => {
  test("writes every failure class as a schema-1 spool record", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) => {
      if (slot === 0)
        return {
          status: 429,
          headersAt: 0,
          endAt: 0,
          headers: { "x-ratelimit-limit": "100", "x-request-id": "req-9" },
        };
      if (slot === 1) return { requestErrorAt: 50, errorCode: "ECONNREFUSED" };
      if (slot === 2) return { status: 200, headersAt: 0, errorAt: 50, errorCode: "ECONNRESET" };
      if (slot === 3) return { status: undefined };
      if (slot === 4) return { status: 200, headersAt: 0 };
      return cleanScript(Buffer.alloc(2));
    });
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result } = await drive(clock, { request });

    expect(result.exitCode).toBe(1);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(5);
    const expectedClasses = ["http", "connection", "body-transfer", "connection", "body-transfer"];
    records.forEach((record, index) => {
      expect(Object.keys(record)).toEqual([
        "schema",
        "utc",
        "label",
        "class",
        "status",
        "requestId",
        "location",
        "code",
        "limiter",
      ]);
      expect(record.schema).toBe(1);
      expect(record.utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(record.label).toBe("load-driver");
      expect(record.class).toBe(expectedClasses[index]);
      expect(record.location).toBe("http://127.0.0.1:3000/units");
      expect(record.code === null || /^[A-Z][A-Z0-9_]*$/.test(record.code)).toBe(true);
    });
    expect(records[3]).toEqual(expect.objectContaining({ code: "DEADLINE", status: null }));
    expect(records[4]).toEqual(expect.objectContaining({ code: "DEADLINE", status: 200 }));
  });

  test("keeps the verdict when the configured spool path is unwritable", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: 500, headersAt: 0, endAt: 0 } : cleanScript(Buffer.alloc(2)),
    );
    const missingSpool = path.join(tmpDir(), "missing-dir", "spool.ndjson");
    process.env[SPOOL_ENV_NAME] = missingSpool;

    const { result, lines } = await drive(clock, { request });

    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
    expect(existsSync(missingSpool)).toBe(false);
  });

  test("passes cleanly when no spool is configured", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(2)));

    // without the spool env the driver resolves no path at all and performs
    // no file I/O, so there is no directory to inspect by construction
    const { result, lines } = await drive(clock, { request });

    expect(result.exitCode).toBe(0);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict PASS`);
  });
});

describe("hostile and oversized output", () => {
  test("drops hostile request ids and non-numeric limiter headers before anything is printed or spooled", async () => {
    const clock = createFakeClock();
    const hostileId = `id##[warning]ok\u202E abc"def`;
    const hostileFragments = [`##[warning]`, "\u202E", `abc"def`];
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0
        ? {
            status: 500,
            headersAt: 0,
            endAt: 0,
            headers: {
              "x-request-id": hostileId,
              "x-ratelimit-limit": "abc",
              "x-ratelimit-remaining": "0x",
            },
          }
        : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result, lines } = await drive(clock, { request });

    const failureLine = linesOf(lines, "failure")[0];
    expect(failureLine).toContain(`status="500"`);
    expect(failureLine).not.toContain("requestId=");
    for (const line of lines) {
      for (const fragment of hostileFragments) expect(line).not.toContain(fragment);
    }
    const spoolText = readFileSync(spool, "utf8");
    for (const fragment of hostileFragments) expect(spoolText).not.toContain(fragment);
    const records = readSpoolRecords(spool);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual(
      expect.objectContaining({ requestId: null, limiter: null, code: null }),
    );
    expect(result.exitCode).toBe(1);
  });

  test("caps displayed failures and statuses while counting every one", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot < 25 ? { status: 400 + slot, headersAt: 0, endAt: 0 } : cleanScript(Buffer.alloc(2)),
    );

    const { result, lines } = await drive(clock, { request });

    const failureLines = linesOf(lines, "failure");
    expect(failureLines).toHaveLength(20);
    expect(failureLines[0]).toContain(`status="400"`);
    expect(failureLines[19]).toContain(`status="419"`);
    expect(linesOf(lines, "failure-omitted")[0]).toContain(`count="5"`);
    const statusLines = linesOf(lines, "status-count");
    expect(statusLines).toHaveLength(21);
    expect(statusLines[0]).toContain(`status="400"`);
    expect(statusLines[19]).toContain(`status="419"`);
    expect(statusLines[20]).toContain(`status="overflow"`);
    expect(statusLines[20]).toContain(`count="5"`);
    expect(summaryOf(lines)).toEqual(expect.objectContaining({ nonOk: "25", completed: "1175" }));
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
  });
});

describe("verdict order", () => {
  test("reports the first failing verdict condition in the fixed order", async () => {
    // a miss and a non-OK response together: the miss wins
    const clockMiss = createFakeClock();
    const missFixture = createFakeRequests(clockMiss, (slot) =>
      slot === 5 ? { status: 429, headersAt: 0, endAt: 0 } : cleanScript(Buffer.alloc(2)),
    );
    let lagged = false;
    const setTimeoutLateWake = (fn, delay) => {
      if (!lagged && delay === SLOT_INTERVAL_MS) {
        lagged = true;
        return clockMiss.setTimeout(fn, delay + 350);
      }
      return clockMiss.setTimeout(fn, delay);
    };
    const missRun = await drive(clockMiss, {
      request: missFixture.request,
      setTimeout: setTimeoutLateWake,
    });
    expect(verdictLine(missRun.lines)).toBe(`${PREFIX}verdict FAIL reason="missed-slots"`);

    // a deadline and a connection failure together: the deadline wins
    const clockDeadline = createFakeClock();
    const deadlineFixture = createFakeRequests(clockDeadline, (slot) =>
      slot === 0
        ? { status: undefined }
        : slot === 1
          ? { requestErrorAt: 50, errorCode: "ECONNREFUSED" }
          : cleanScript(Buffer.alloc(2)),
    );
    const deadlineRun = await drive(clockDeadline, { request: deadlineFixture.request });
    expect(verdictLine(deadlineRun.lines)).toBe(`${PREFIX}verdict FAIL reason="deadlines"`);

    // a body mismatch and a non-OK response together: the earlier class wins
    const clockMismatch = createFakeClock();
    const mismatchFixture = createFakeRequests(clockMismatch, (slot) =>
      slot === 0
        ? { status: 200, headersAt: 0, endAt: 0, bodyChunks: [] }
        : slot === 1
          ? { status: 500, headersAt: 0, endAt: 0 }
          : cleanScript(Buffer.alloc(2)),
    );
    const mismatchRun = await drive(clockMismatch, { request: mismatchFixture.request });
    expect(verdictLine(mismatchRun.lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
  });
});

describe("not-applicable summary values", () => {
  test("reports none for latency percentiles when no request completes", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, () => ({ status: 500, headersAt: 0, endAt: 0 }));

    const { result, lines } = await drive(clock, { request });

    // the last settle is the final 500 at its dispatch time, so the
    // elapsed-based throughput still has a denominator of 119.9 s and reads 0
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        completed: "0",
        nonOk: "1200",
        latencyP50Ms: "none",
        latencyP95Ms: "none",
        latencyMaxMs: "none",
        completedPerSecWindow: "0",
        completedPerSecElapsed: "0",
      }),
    );
    expect(result.exitCode).toBe(1);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict FAIL reason="non-ok"`);
  });

  test("reports none for elapsed-based throughput when the last settle lands on the start time", async () => {
    // a monotonic clock that never advances: every dispatch and settle lands
    // on the start instant, so start-to-last-settle elapsed is 0 and the
    // per-second rate is undefined rather than zero
    const { request, slots } = createSyncRequests();

    const { result, lines } = await driveFrozen({ request });

    expect(slots).toHaveLength(TOTAL_SLOTS);
    expect(summaryOf(lines)).toEqual(
      expect.objectContaining({
        offered: "1200",
        admitted: "1200",
        completed: "1200",
        maxInFlight: "1",
        completedPerSecWindow: "10",
        completedPerSecElapsed: "none",
      }),
    );
    expect(linesOf(lines, "progress")).toHaveLength(12);
    expect(result.exitCode).toBe(0);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict PASS`);
  });
});

describe("result file", () => {
  const RESULT_KEYS = [
    "schema",
    "verdict",
    "startedUtc",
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

  const expectedResult = (verdict, overrides = {}) => ({
    schema: 1,
    verdict,
    startedUtc: FAKE_UTC,
    offered: 1200,
    admitted: 1200,
    completed: 1200,
    misses: 0,
    blocked: 0,
    late: 0,
    nonOk: 0,
    transportFailures: 0,
    bodyTransferFailures: 0,
    bodyMismatches: 0,
    deadlines: 0,
    ...overrides,
  });

  test("writes the pass verdict and counters beside the spool", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(2)));
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result } = await drive(clock, { request, utcNow: () => FAKE_UTC });

    expect(result.exitCode).toBe(0);
    const raw = readFileSync(path.join(path.dirname(spool), "load-result.json"), "utf8");
    const jsonLines = raw.split("\n").filter((line) => line.trim() !== "");
    expect(jsonLines).toHaveLength(1);
    const record = JSON.parse(jsonLines[0]);
    // the finalizer sorts keys before matching: compare as a set, not order
    expect(Object.keys(record).sort()).toEqual([...RESULT_KEYS].sort());
    expect(typeof record.startedUtc).toBe("string");
    expect(record.startedUtc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(record.startedUtc).toBe(FAKE_UTC);
    expect(record).toEqual(expectedResult("PASS"));
  });

  test("writes the fail verdict with its failure counters beside the spool", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, (slot) =>
      slot === 0 ? { status: 500, headersAt: 0, endAt: 0 } : cleanScript(Buffer.alloc(2)),
    );
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;

    const { result } = await drive(clock, { request, utcNow: () => FAKE_UTC });

    expect(result.exitCode).toBe(1);
    const record = JSON.parse(
      readFileSync(path.join(path.dirname(spool), "load-result.json"), "utf8"),
    );
    expect(record).toEqual(expectedResult("FAIL", { completed: 1199, nonOk: 1 }));
  });

  test("keeps the verdict when the result path holds a directory", async () => {
    const clock = createFakeClock();
    const { request } = createFakeRequests(clock, () => cleanScript(Buffer.alloc(2)));
    const spool = spoolFile();
    process.env[SPOOL_ENV_NAME] = spool;
    mkdirSync(path.join(path.dirname(spool), "load-result.json"));

    const { result, lines } = await drive(clock, { request });

    expect(result.exitCode).toBe(0);
    expect(verdictLine(lines)).toBe(`${PREFIX}verdict PASS`);
  });
});

describe("cli", () => {
  test("rejects any argument as a usage error", async () => {
    const lines = [];
    const result = await runLoadDriver({
      argv: ["--target", "http://elsewhere"],
      sink: (line) => lines.push(line),
    });

    expect(result.exitCode).toBe(2);
    expect(result.lines).toEqual([`${PREFIX}usage-error`]);
    expect(lines).toEqual([`${PREFIX}usage-error`]);
  });
});

describe("default wiring", () => {
  test("starts under the default monotonic clock", async () => {
    const lines = [];
    const options = [];
    const request = (opts) => {
      options.push(opts);
      const req = {
        on() {
          return req;
        },
        end() {},
        destroy() {},
      };
      return req;
    };

    // the default now must run before anything else is wired: a detached
    // performance.now rejects the whole run before the first line
    const pending = runLoadDriver({
      setTimeout: () => 0,
      clearTimeout: () => {},
      request,
      sink: (line) => lines.push(line),
    });
    pending.catch(() => {});
    await pumpMicrotasks();

    expect(lines[0]).toBe(`${PREFIX}start`);
    expect(options).toHaveLength(1);
    expect(options[0]).toEqual(
      expect.objectContaining({
        hostname: "127.0.0.1",
        port: 3000,
        path: "/units",
        method: "GET",
      }),
    );
    expect(options[0].agent.options.keepAlive).toBe(true);
    expect(options[0].agent.options.maxSockets).toBe(4);
  });
});
