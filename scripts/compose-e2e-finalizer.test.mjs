import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  cmdlineArgvMatches,
  defaultCapture,
  defaultRunner,
  parseDockerSizeBytes,
  parseStatsMemory,
  recordFileKind,
  runPhase,
  scanLogText,
} from "./compose-e2e-finalizer.mjs";

/**
 * Behavior tests for the Compose e2e finalizer: verdicts and exit codes per
 * lifecycle scenario, streamed output ordering, the deadline kill of the
 * whole command tree, the capture spooler subprocess, evidence-before-
 * cleanup ordering, the self-test fixture path, and the output contract
 * under hostile field data. Fake runners carry a call log and canned
 * outputs; the process-level tests run real node/sleep processes and a PATH
 * shim instead of Docker; the clock is fixed where timing does not matter.
 */

const PREFIX = "compose-finalizer ";
const WORKLOAD_CUTOFF = "2026-03-01T12:00:00.000Z";
const LOG_TS_BDD = "2026-03-01T11:33:00.000Z";
const FINALIZER_SCRIPT = fileURLToPath(new URL("./compose-e2e-finalizer.mjs", import.meta.url));
const HELPER_FAILURES_FILE = "helper-failures.ndjson";

const tmpDirs = [];
function tmpDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "finalizer-test-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

function hexId(n) {
  return n.toString(16).padStart(64, "0");
}
const ID_A = hexId(0xaaaa);
const ID_B = hexId(0xbbbb);
const ID_UNKNOWN = hexId(0xcccc);

function baseRecord(overrides = {}) {
  return {
    version: 1,
    observationStartUtc: "2026-03-01T11:30:00.000Z",
    jobKey: { runId: "1001", runAttempt: "3", job: "e2e" },
    project: "dc-reentry-unlocked",
    service: "api",
    captureStatus: "started",
    capturePid: 4242,
    bootAttempted: true,
    bootAttemptUtc: "2026-03-01T11:30:05.000Z",
    bootExitCode: 0,
    boot: {
      id: ID_A,
      imageId: "sha256:" + hexId(0x11),
      restartCount: 0,
      oomKilled: false,
      status: "running",
      health: "healthy",
      startedAt: "2026-03-01T11:30:10.000Z",
    },
    // the workload wrapper's recorded suite windows for a complete matrix job
    windows: [
      {
        name: "bdd",
        startUtc: "2026-03-01T11:32:00.000Z",
        endUtc: "2026-03-01T11:34:00.000Z",
        exitCode: 0,
      },
      {
        name: "spec",
        startUtc: "2026-03-01T11:34:00.000Z",
        endUtc: "2026-03-01T11:36:00.000Z",
        exitCode: 0,
      },
    ],
    ...overrides,
  };
}

function writeRecordFile(recordDir, record) {
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(path.join(recordDir, "observation.json"), JSON.stringify(record, null, 2));
}

function writeStatusFile(recordDir, status) {
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(path.join(recordDir, "capture-status.json"), `${JSON.stringify({ status })}\n`);
}

/** The valid 14-key driver completion record line for the sustained fixture window. */
function validLoadResult() {
  return `${JSON.stringify({
    schema: 1,
    verdict: "PASS",
    startedUtc: "2026-03-01T11:40:05.000Z",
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
  })}\n`;
}
const resultFile = (dir) => path.join(dir, "load-result.json");

function psRow(id, overrides = {}) {
  return {
    ID: id,
    Name: "dc-reentry-unlocked-api-1",
    Project: "dc-reentry-unlocked",
    Service: "api",
    State: "running",
    Health: "healthy",
    ExitCode: 0,
    ...overrides,
  };
}

function inspectJson(id, overrides = {}) {
  const state = {
    Status: "running",
    Running: true,
    Restarting: false,
    OOMKilled: false,
    ExitCode: 0,
    StartedAt: "2026-03-01T11:30:10.000Z",
    FinishedAt: "0001-01-01T00:00:00Z",
    Health: { Status: "healthy", FailingStreak: 0 },
    ...overrides.State,
  };
  return JSON.stringify([
    {
      Id: id,
      Image: "sha256:" + hexId(0x11),
      RestartCount: 0,
      State: state,
      ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== "State")),
    },
  ]);
}
function eventLine(action, id, timeNano, attrs = {}) {
  const attributes = { name: "dc-reentry-unlocked-api-1", image: "sha256:" + hexId(0x11) };
  if (attrs.exitCode !== undefined) attributes.exitCode = String(attrs.exitCode);
  return (
    JSON.stringify({
      Type: "container",
      Action: action,
      Actor: { ID: id, Attributes: attributes },
      time: 1772000000,
      timeNano,
    }) + "\n"
  );
}

const LOG_TS = "2026-03-01T11:35:00.000Z";

/** The spool evidence a complete capture must hold for the boot container. */
function stableSpoolEvents() {
  return eventLine("start", ID_A, 1000) + eventLine("health_status", ID_A, 2000);
}

function pinoLine(level, msg, extras = {}, ts = LOG_TS) {
  return `${ts} ${JSON.stringify({ level, msg, time: 1772000000000, ...extras })}\n`;
}

/** A structured helper-failure record line the e2e helper persists on 429s. */
function helperFailureLine(overrides = {}) {
  return (
    JSON.stringify({
      schema: 1,
      utc: LOG_TS,
      label: "card helper",
      class: "http",
      status: 429,
      requestId: "helper-429-1",
      location: "http://127.0.0.1:3000/api/units",
      code: null,
      limiter: { limit: 100000, remaining: 0, reset: 59, retryAfter: 59 },
      ...overrides,
    }) + "\n"
  );
}

const reply = (stdout, over = {}) => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
  overflow: false,
  ...over,
});

function routeRunner(log, routes) {
  return async (args, opts = {}) => {
    log.push({ args: [...args], opts: { ...opts } });
    for (const route of routes) {
      if (route.when(args)) {
        return typeof route.reply === "function" ? route.reply(args, opts) : route.reply;
      }
    }
    throw new Error("unexpected command: " + args.join(" "));
  };
}

const isPs = (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "ps";
const isUp = (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "up";
const isDown = (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "down";
const isInspect = (args, id) =>
  args[0] === "docker" && args[1] === "container" && args[2] === "inspect" && args[3] === id;
const isLogs = (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "logs";
const isReplay = (args) => args[0] === "docker" && args[1] === "events";

function cleanRoutes({ logsStdout = "", eventsStdout = "", psStdout = null } = {}) {
  return [
    { when: isPs, reply: reply(psStdout ?? `${JSON.stringify(psRow(ID_A))}\n`) },
    { when: (args) => isInspect(args, ID_A), reply: reply(inspectJson(ID_A)) },
    { when: isLogs, reply: reply(logsStdout) },
    { when: isReplay, reply: reply(eventsStdout) },
    { when: isDown, reply: reply("") },
  ];
}

// the boot id vanished from discovery: inspecting it fails like a gone
// container would
const goneContainer = (id) => ({
  when: (args) => isInspect(args, id),
  reply: reply("", { code: 1 }),
});

function cleanLogsStdout() {
  // the nested req/res shape is what Fastify's built-in logger emits; the two
  // incoming-request lines are the observable traffic the request-budget gate
  // requires inside each recorded suite window (bdd then spec)
  return (
    pinoLine(
      30,
      "incoming request",
      { reqId: 10, req: { method: "GET", url: "/api/units" } },
      LOG_TS_BDD,
    ) +
    pinoLine(
      30,
      "incoming request",
      { reqId: 11, req: { method: "GET", url: "/api/units" } },
      LOG_TS,
    ) +
    pinoLine(30, "server listening", { reqId: 1 }) +
    pinoLine(30, "request completed", {
      reqId: 2,
      req: { method: "GET", url: "/api/units?ward=5" },
      res: { statusCode: 200 },
      responseTime: 12,
    }) +
    pinoLine(40, "slow query", {
      reqId: 3,
      req: { method: "GET", url: "/api/units" },
      res: { statusCode: 200 },
      responseTime: 900,
    }) +
    "not-json-at-all\n"
  );
}

function captureFake(log, outcome = { ok: true, wasRunning: true }) {
  return {
    async start(argv, hook) {
      log.push({ args: [...argv], opts: { ...hook } });
      return outcome?.start ?? { ok: true, pid: 777 };
    },
    async stop(pid, hook) {
      log.push({ args: ["capture-stop", String(pid)], opts: { ...hook } });
      return typeof outcome === "function" ? outcome(pid, hook) : outcome;
    },
  };
}

function assertContractShape(lines) {
  for (const line of lines) {
    expect(line.startsWith(PREFIX), `line keeps prefix: ${line.slice(0, 60)}`).toBe(true);
    expect(
      line.startsWith("::"),
      `line must not start a workflow command: ${line.slice(0, 40)}`,
    ).toBe(false);
    for (const ch of line) {
      expect(ch.charCodeAt(0) >= 0x20, "line holds a raw control character").toBe(true);
    }
    expect(line.length <= 2000, "line exceeds the 2000 character cap").toBe(true);
  }
}

function verdictLine(lines) {
  return lines.find((l) => l.startsWith(PREFIX + "verdict "));
}
function verdictValue(lines) {
  return verdictLine(lines)?.split(" ")[2] ?? null;
}
function reasonValue(lines) {
  const m = verdictLine(lines)?.match(/reason="([a-z-]+)"/);
  return m ? m[1] : null;
}
function budgetLine(lines) {
  return lines.find((l) => l.startsWith(PREFIX + "budget-verdict "));
}
function budgetVerdictValue(lines) {
  return budgetLine(lines)?.split(" ")[2] ?? null;
}
function budgetReasonValue(lines) {
  const m = budgetLine(lines)?.match(/reason="([a-z0-9-]+)"/);
  return m ? m[1] : null;
}

function collectSink() {
  const lines = [];
  return { lines, sink: (line) => lines.push(line) };
}

async function finalize(argv, deps) {
  const fixedClock = {
    setTimeout: () => ({ cleared: false }),
    clearTimeout: () => {},
  };
  const collected = collectSink();
  const res = await runPhase("finalize", argv, {
    clock: fixedClock,
    ...collected,
    ...deps,
  });
  return { ...res, lines: collected.lines };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function exitCodeOf(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("capture subprocess timed out"));
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("streamed output", () => {
  test("streams the boot-attempt line to the sink before spawning compose up", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const sinkLines = [];
    let sinkLengthAtSpawn = -1;
    const runner = async (args) => {
      if (isUp(args)) {
        sinkLengthAtSpawn = sinkLines.length;
        return reply("");
      }
      throw new Error("unexpected command: " + args.join(" "));
    };

    const res = await runPhase("up", [], {
      recordDir: dir,
      runner,
      sink: (line) => sinkLines.push(line),
      now: () => WORKLOAD_CUTOFF,
    });

    const attemptIndex = sinkLines.findIndex((l) => l.startsWith(PREFIX + "boot-attempt "));
    expect(attemptIndex).toBeGreaterThanOrEqual(0);
    expect(sinkLengthAtSpawn).toBeGreaterThan(attemptIndex);
    expect(res.exitCode).toBe(0);
  });

  test("streams each evidence section to the sink before the next command starts", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const sinkLines = [];
    const seenAtCommand = {};
    const base = routeRunner([], cleanRoutes({ logsStdout: cleanLogsStdout() }));
    const runner = async (args, opts) => {
      if (isPs(args)) seenAtCommand.ps = [...sinkLines];
      if (isLogs(args)) seenAtCommand.logs = [...sinkLines];
      if (isReplay(args)) seenAtCommand.replay = [...sinkLines];
      if (isDown(args)) seenAtCommand.down = [...sinkLines];
      return base(args, opts);
    };

    const res = await finalize([], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
      sink: (line) => sinkLines.push(line),
    });

    expect(seenAtCommand.ps.some((l) => l.startsWith(PREFIX + "boot-checkpoint id="))).toBe(true);
    expect(seenAtCommand.logs.some((l) => l.startsWith(PREFIX + "ps-count count="))).toBe(true);
    expect(seenAtCommand.logs.some((l) => l.startsWith(PREFIX + "ps project="))).toBe(true);
    expect(seenAtCommand.replay.some((l) => l.startsWith(PREFIX + "logs service="))).toBe(true);
    expect(seenAtCommand.down.some((l) => l.startsWith(PREFIX + "event-count "))).toBe(true);
    expect(seenAtCommand.down.some((l) => l.startsWith(PREFIX + "inspect id="))).toBe(true);
    expect(seenAtCommand.down.some((l) => l.startsWith(PREFIX + "verdict "))).toBe(true);
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });
});

describe("deadline kill of the whole command tree", () => {
  test("kills the sleeping grandchild with the parent and settles within two seconds", async () => {
    const dir = tmpDir();
    const pidFile = path.join(dir, "grandchild.pid");
    const script =
      'const { spawn } = require("node:child_process");' +
      'const { writeFileSync } = require("node:fs");' +
      'const c = spawn("sleep", ["30"]);' +
      "writeFileSync(process.env.FINALIZER_TEST_PIDFILE, String(c.pid));" +
      "setInterval(() => {}, 1000);";
    process.env.FINALIZER_TEST_PIDFILE = pidFile;
    let gcPid = null;
    const started = Date.now();
    const pending = defaultRunner(["node", "-e", script], { deadlineMs: 200, maxBytes: 65536 });
    try {
      while (gcPid === null && Date.now() - started < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          gcPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
        } catch {}
      }
      const result = await pending;
      const elapsed = Date.now() - started;

      expect(Number.isInteger(gcPid)).toBe(true);
      expect(result.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(2000);
      let gone = false;
      const reapDeadline = Date.now() + 2000;
      while (Date.now() < reapDeadline) {
        if (!alive(gcPid)) {
          gone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(gone, "the sleeping grandchild must be dead after the deadline").toBe(true);
    } finally {
      delete process.env.FINALIZER_TEST_PIDFILE;
      if (gcPid !== null) {
        try {
          process.kill(gcPid, "SIGKILL");
        } catch {}
      }
    }
  }, 15000);
});

describe("defaultRunner detachment", () => {
  test("runs detached only for commands that carry a deadline", async () => {
    // the child reports its own pid and pgid via ps while it is still alive:
    // a detached child leads its own group (pgid === pid), an attached one
    // sits in the runner's group (pgid === an ancestor pid)
    const script =
      'const { execFileSync } = require("node:child_process");' +
      "const pid = String(process.pid);" +
      'const pgid = execFileSync("ps", ["-o", "pgid=", "-p", pid], { encoding: "utf8" }).trim();' +
      'process.stdout.write(pid + "/" + pgid);';
    const detached = await defaultRunner(["node", "-e", script], { deadlineMs: 5000 });
    const attached = await defaultRunner(["node", "-e", script], { deadlineMs: null });
    const [detachedPid, detachedPgid] = detached.stdout
      .trim()
      .split("/")
      .map((v) => Number.parseInt(v, 10));
    const [attachedPid, attachedPgid] = attached.stdout
      .trim()
      .split("/")
      .map((v) => Number.parseInt(v, 10));

    expect(Number.isInteger(detachedPid) && Number.isInteger(detachedPgid)).toBe(true);
    expect(Number.isInteger(attachedPid) && Number.isInteger(attachedPgid)).toBe(true);
    expect(detachedPgid, "a deadline command leads its own process group").toBe(detachedPid);
    expect(attachedPgid, "a deadline-less command stays in the runner's group").not.toBe(
      attachedPid,
    );
  }, 15000);

  test("removes its signal forwarders when the child closes so none linger on the process", async () => {
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    const result = await defaultRunner(["node", "-e", ""], {
      deadlineMs: 5000,
      forwardSignals: true,
    });

    expect(result.code).toBe(0);
    expect(process.listenerCount("SIGINT"), "no SIGINT forwarder may outlive the child").toBe(
      sigintBefore,
    );
    expect(process.listenerCount("SIGTERM"), "no SIGTERM forwarder may outlive the child").toBe(
      sigtermBefore,
    );
  }, 15000);
});

describe("finalize verdicts", () => {
  test("passes clean evidence with a stable container id", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, "events.ndjson"),
      eventLine("start", ID_A, 1000) +
        eventLine("health_status", ID_A, 2000) +
        // an event for a container this job never discovered must be
        // counted, never silently dropped
        eventLine("die", ID_UNKNOWN, 3000),
    );
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));
    const capture = captureFake([]);

    const res = await finalize([], { recordDir: dir, runner, capture, now: () => WORKLOAD_CUTOFF });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.startsWith(PREFIX + 'events-unknown-id-count count="1"'))).toBe(
      true,
    );
    expect(log.some((c) => isDown(c.args))).toBe(true);
    assertContractShape(res.lines);
  });

  test("counts and timelines suffixed health transitions from the spool and the replay", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    // Docker emits health transitions with a status suffix after the bare
    // action ("health_status: healthy"); the spool and the replay both carry
    // them, and dedup must collapse the overlap to one per transition.
    const spoolEvents =
      eventLine("start", ID_A, 1000) +
      eventLine("health_status: healthy", ID_A, 2000) +
      eventLine("health_status: unhealthy", ID_A, 3000);
    writeFileSync(path.join(dir, "events.ndjson"), spoolEvents);
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(
      log,
      cleanRoutes({ logsStdout: cleanLogsStdout(), eventsStdout: spoolEvents }),
    );

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    const countLine = res.lines.find((l) => l.startsWith(PREFIX + "event-count "));
    expect(countLine).toBeDefined();
    expect(countLine).toContain('health_status="2"');
    const healthActions = res.lines
      .filter((l) => l.startsWith(PREFIX + "event "))
      .map((l) => l.match(/action="([^"]+)"/)?.[1])
      .filter((a) => a?.startsWith("health_status"));
    expect(healthActions).toEqual(["health_status: healthy", "health_status: unhealthy"]);
    assertContractShape(res.lines);
  });

  test("fails unstable when the boot checkpoint already counted a restart", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ boot: { ...baseRecord().boot, restartCount: 1 } }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(reasonValue(res.lines)).toBe("restart-count");
    expect(res.lines.some((l) => l.includes('restart-evidence kind="restart-count"'))).toBe(true);
    assertContractShape(res.lines);
  });

  test("fails unstable on live inspect restart evidence even when the boot was never marked attempted", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null, capturePid: undefined }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A, { RestartCount: 1 })) },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    assertContractShape(res.lines);
  });

  test("fails unstable on a checkpointed oom kill even when the final inspect fails", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ boot: { ...baseRecord().boot, oomKilled: true } }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("") },
      goneContainer(ID_A),
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(res.lines.some((l) => l.includes('restart-evidence kind="oom-killed"'))).toBe(true);
    assertContractShape(res.lines);
  });

  test("fails unstable when a final inspect shows a restart count", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A, { RestartCount: 1 })) },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    assertContractShape(res.lines);
  });

  test("fails unstable when the final container reports an oom kill", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      {
        when: (a) => isInspect(a, ID_A),
        reply: reply(inspectJson(ID_A, { State: { OOMKilled: true, ExitCode: 137 } })),
      },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(res.lines.some((l) => l.includes('restart-evidence kind="oom-killed"'))).toBe(true);
    assertContractShape(res.lines);
  });

  test("fails unstable when an oom notification correlates with a die of the same container", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, "events.ndjson"),
      eventLine("start", ID_A, 1000) +
        eventLine("oom", ID_A, 2000) +
        eventLine("die", ID_A, 3000, { exitCode: 137 }) +
        eventLine("start", ID_A, 4000),
    );
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    assertContractShape(res.lines);
  });

  test("stays inconclusive for a lone oom notification without a correlated die", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, "events.ndjson"),
      eventLine("start", ID_A, 1000) + eventLine("oom", ID_A, 2000),
    );
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("lone-oom-notification");
    assertContractShape(res.lines);
  });

  test("stays inconclusive when the final container id differs and no restart is proven", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), eventLine("start", ID_B, 1000));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_B))}\n`) },
      { when: (a) => isInspect(a, ID_B), reply: reply(inspectJson(ID_B)) },
      goneContainer(ID_A),
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("changed-container-id");
    assertContractShape(res.lines);
  });

  test("fails unstable instead of inconclusive when the changed id carries restart evidence", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), eventLine("start", ID_B, 1000));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_B))}\n`) },
      { when: (a) => isInspect(a, ID_B), reply: reply(inspectJson(ID_B, { RestartCount: 1 })) },
      goneContainer(ID_A),
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    assertContractShape(res.lines);
  });

  test("stays inconclusive when the boot id is missing from final discovery", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("") },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A)) },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("missing-boot-id");
    assertContractShape(res.lines);
  });

  test("stays inconclusive when docker evidence commands fail after an attempted boot", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const runner = async () => {
      throw new Error("docker unavailable");
    };

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(res.lines.some((l) => l.startsWith(PREFIX + "boot-checkpoint id="))).toBe(true);
    assertContractShape(res.lines);
  });

  test("treats a failed ps discovery without a record as an evidence failure, not as no api container", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("", { code: 1 }) },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("evidence-command-failure");
    assertContractShape(res.lines);
  });

  test("treats a failed ps discovery before an attempted boot as an evidence failure, never not attempted", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null, capturePid: undefined }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("", { code: 1 }) },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("evidence-command-failure");
    assertContractShape(res.lines);
  });

  test("reports not attempted when the record shows no boot attempt", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null, capturePid: undefined }));
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ psStdout: "" }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("NOT_ATTEMPTED");
    expect(log.some((c) => isDown(c.args))).toBe(true);
    assertContractShape(res.lines);
  });

  test("reports not attempted when no record exists and no containers exist", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("NOT_ATTEMPTED");
    assertContractShape(res.lines);
  });

  test("stays inconclusive when a record is missing but containers exist", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("missing-observation-start");
    assertContractShape(res.lines);
  });

  test("exits zero and emits no workflow command when evidence is clean", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.startsWith("::"))).toBe(false);
    // the non-JSON log fixture line never reaches any emitted line
    expect(res.lines.every((l) => !l.includes("not-json-at-all"))).toBe(true);
    assertContractShape(res.lines);
  });

  test("keeps the verdict text and exits nonzero for an abnormal final state without restart evidence", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      {
        when: (a) => isInspect(a, ID_A),
        reply: reply(
          inspectJson(ID_A, { State: { Status: "exited", Running: false, Health: undefined } }),
        ),
      },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.includes("abnormal-final-state true"))).toBe(true);
    expect(res.lines.some((l) => l.includes("restart-evidence"))).toBe(false);
    const stored = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(stored.verdict).toBe("PASS");
    expect(stored.abnormalFinalState).toBe(true);
    assertContractShape(res.lines);
  });

  test("flags an unhealthy final state as abnormal when a boot was identified", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A, { Health: "unhealthy" }))}\n`) },
      {
        when: (a) => isInspect(a, ID_A),
        reply: reply(
          inspectJson(ID_A, { State: { Health: { Status: "unhealthy", FailingStreak: 3 } } }),
        ),
      },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.exitCode).toBe(1);
    expect(res.lines.some((l) => l.includes("abnormal-final-state true"))).toBe(true);
    assertContractShape(res.lines);
  });

  test("reports cleanup failure separately and exits nonzero", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, [
      ...cleanRoutes({ logsStdout: cleanLogsStdout() }).slice(0, 4),
      { when: isDown, reply: reply("", { code: 1 }) },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.startsWith(PREFIX + "cleanup-status failed"))).toBe(true);
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("emits every evidence command and the verdict before the compose down call even when ps and inspect fail", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const log = [];
    const routes = [
      { when: isPs, reply: reply("", { code: 1 }) },
      { when: (a) => isInspect(a, ID_A), reply: reply("", { code: 1 }) },
      { when: isLogs, reply: reply("") },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ];
    const runner = routeRunner(log, routes);
    const captureLog = [];
    const capture = captureFake(captureLog);

    const res = await finalize([], { recordDir: dir, runner, capture });

    const downIndex = log.findIndex((c) => isDown(c.args));
    expect(downIndex).toBeGreaterThanOrEqual(0);
    expect(log.some((c) => isPs(c.args))).toBe(true);
    expect(log.some((c) => isLogs(c.args))).toBe(true);
    expect(log.some((c) => isReplay(c.args))).toBe(true);
    const indexesOf = (probe) => log.map((c, i) => (probe(c.args) ? i : -1)).filter((i) => i >= 0);
    const inspectIndexes = indexesOf((a) => isInspect(a, ID_A));
    expect(inspectIndexes.length, "the boot id is inspected once early and once finally").toBe(2);
    for (const probe of [isPs, isLogs, isReplay]) {
      expect(
        log.findIndex((c) => probe(c.args)),
        `${probe.name || "command"} must precede the down call`,
      ).toBeLessThan(downIndex);
    }
    expect(indexesOf(isLogs)[0], "logs run before the event replay").toBeLessThan(
      indexesOf(isReplay)[0],
    );
    expect(indexesOf(isReplay)[0], "the final inspect comes after the replay").toBeLessThan(
      inspectIndexes[1],
    );
    expect(inspectIndexes[1], "the final inspect precedes the down call").toBeLessThan(downIndex);
    const cleanupLineIndex = res.lines.findIndex((l) => l.startsWith(PREFIX + "cleanup-status "));
    const verdictLineIndex = res.lines.findIndex((l) => l.startsWith(PREFIX + "verdict "));
    expect(cleanupLineIndex).toBeGreaterThanOrEqual(0);
    expect(verdictLineIndex).toBeGreaterThanOrEqual(0);
    expect(verdictLineIndex, "the verdict line lands before cleanup").toBeLessThan(
      cleanupLineIndex,
    );
    const evidenceLineIndexes = res.lines
      .map((l, i) =>
        l.includes("evidence-error") || l.includes("boot-checkpoint") || l.includes("event ")
          ? i
          : -1,
      )
      .filter((i) => i !== -1);
    for (const i of evidenceLineIndexes) expect(i < cleanupLineIndex).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    assertContractShape(res.lines);
  });

  test("orders ps, inspect, logs, capture close, replay and the final inspect before the verdict and the down call on clean evidence", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    // snapshot the record at the moment the replay call fires
    let recordAtReplay = null;
    const routes = [
      {
        when: isReplay,
        reply: () => {
          try {
            recordAtReplay = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
          } catch {
            recordAtReplay = null;
          }
          return reply("");
        },
      },
      ...cleanRoutes({ logsStdout: cleanLogsStdout() }),
    ];
    const runner = routeRunner(log, routes);
    const sinkLines = [];
    let sinkAtDown = [];
    const wrapped = async (args, opts) => {
      if (isDown(args)) sinkAtDown = [...sinkLines];
      return runner(args, opts);
    };

    const res = await finalize([], {
      recordDir: dir,
      runner: wrapped,
      capture: captureFake(log),
      sink: (line) => sinkLines.push(line),
    });

    const indexesOf = (probe) => log.map((c, i) => (probe(c.args) ? i : -1)).filter((i) => i >= 0);
    const downIndex = indexesOf(isDown)[0];
    const inspectIndexes = indexesOf((a) => isInspect(a, ID_A));
    expect(downIndex).toBeGreaterThanOrEqual(0);
    expect(indexesOf(isPs).length).toBe(1);
    expect(inspectIndexes.length, "the known ids are inspected early and finally").toBe(2);
    expect(indexesOf(isLogs)[0]).toBeGreaterThan(inspectIndexes[0]);
    expect(indexesOf(isLogs)[0]).toBeLessThan(indexesOf(isReplay)[0]);
    expect(indexesOf(isReplay)[0]).toBeLessThan(inspectIndexes[1]);
    expect(inspectIndexes[1]).toBeLessThan(downIndex);
    const captureStopIndex = log.findIndex((c) => c.args[0] === "capture-stop");
    expect(captureStopIndex).toBeGreaterThanOrEqual(0);
    expect(captureStopIndex, "the capture stops before the event replay runs").toBeLessThan(
      indexesOf(isReplay)[0],
    );
    expect(
      typeof recordAtReplay?.lifecycleCutoffUtc === "string" &&
        Number.isFinite(Date.parse(recordAtReplay.lifecycleCutoffUtc)),
      "the record carries a lifecycle cutoff value before the replay call",
    ).toBe(true);
    expect(sinkAtDown.some((l) => l.startsWith(PREFIX + "verdict "))).toBe(true);
    expect(sinkAtDown.some((l) => l.startsWith(PREFIX + "inspect id="))).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(verdictValue(sinkLines)).toBe("PASS");
    assertContractShape(sinkLines);
  });

  test("still cleans up and fails closed with a verdict when the evidence pass throws", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const log = [];
    const runner = routeRunner(log, [{ when: isDown, reply: reply("") }]);

    const res = await finalize([], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
      now: () => {
        throw new Error("clock exploded");
      },
    });

    expect(log.some((c) => isDown(c.args))).toBe(true);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("internal-error");
    expect(res.lines.some((l) => l.startsWith(PREFIX + "internal-error code="))).toBe(true);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "cleanup-status ok"))).toBe(true);
    expect(res.lines.join("\n")).not.toContain("clock exploded");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("reports capture-not-started when the record shows the spooler never started", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ captureStatus: "failed" }));
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("capture-not-started");
    assertContractShape(res.lines);
  });

  test("reports capture-no-boot-events when a started capture holds no events for the boot id", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), eventLine("die", ID_UNKNOWN, 1000));
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("capture-no-boot-events");
    assertContractShape(res.lines);
  });

  test("reports capture-no-boot-events when the spool holds the boot start but no health event", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), eventLine("start", ID_A, 1000));
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("capture-no-boot-events");
    assertContractShape(res.lines);
  });

  test("stays inconclusive when the spooler status never reached stopped", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "overflow");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("capture-incomplete");
    assertContractShape(res.lines);
  });

  test("flags truncated api logs when the log cap is hit", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));
    const original = runner;
    const overflowing = async (args, opts) => {
      const result = await original(args, opts);
      if (isLogs(args)) return { ...result, overflow: true };
      return result;
    };

    const res = await finalize([], {
      recordDir: dir,
      runner: overflowing,
      capture: captureFake([]),
    });

    expect(res.lines.some((l) => l.startsWith(PREFIX + 'logs-truncated truncated="true"'))).toBe(
      true,
    );
    assertContractShape(res.lines);
  });

  test("counts every log line beyond the display sample cap before any truncation", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeStatusFile(dir, "stopped");
    const lateMarker = "late-line-beyond-cap-7f3k";
    // far more lines than the old display cap and more than the sample caps:
    // every line must reach the counts, the tail must survive as a bounded
    // sample, and nothing may be dropped before counting
    const manyLines =
      `${LOG_TS} ${JSON.stringify({ level: 30, msg: "tick" })}\n`.repeat(200003) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 11, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      `${LOG_TS} ${JSON.stringify({ level: 30, msg: lateMarker })}\n`;
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: manyLines }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    const logsLine = res.lines.find((l) => l.startsWith(PREFIX + "logs service="));
    expect(logsLine).toContain('lines="200006"');
    // the last line beyond the cap is counted and surfaces only through the
    // bounded last-line sample — never by dumping the tail
    const lastSample = res.lines.filter((l) => l.includes(`scope="last"`));
    expect(lastSample.some((l) => l.includes(lateMarker))).toBe(true);
    expect(lastSample.length).toBeLessThanOrEqual(10);
    const tickCount = res.lines.find((l) => l.includes(`msg="tick"`));
    expect(tickCount).toContain('count="200003"');
    assertContractShape(res.lines);
  }, 30000);

  test("parses a pretty json array from compose ps like the json-lines shape", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(
      log,
      cleanRoutes({
        psStdout: JSON.stringify([psRow(ID_A)], null, 2),
        logsStdout: cleanLogsStdout(),
      }),
    );

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.startsWith(PREFIX + 'ps-count count="1"'))).toBe(true);
    assertContractShape(res.lines);
  });

  test("fails closed on a record whose service does not validate", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ service: "Bad Service" }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("bad-record-service");
    expect(log.some((c) => isLogs(c.args))).toBe(false);
    assertContractShape(res.lines);
  });

  test("fails closed on a record whose observation start is not ISO", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ observationStartUtc: "not-a-timestamp" }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A)) },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("bad-observation-start");
    expect(log.some((c) => isLogs(c.args))).toBe(false);
    expect(log.some((c) => isReplay(c.args))).toBe(false);
    assertContractShape(res.lines);
  });

  test("fails closed with record-unreadable on a corrupt record even when ps shows no api container", async () => {
    const dir = tmpDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "observation.json"), "{ this is not json");
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // a present but unparsable record is never "no record": no-record may
    // only mean the file is genuinely absent
    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("record-unreadable");
    assertContractShape(res.lines);
  });

  test("fails closed on a record whose project is not a string or null", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ project: {} }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("bad-record-project");
    assertContractShape(res.lines);
  });
});

describe("finalize mode selection", () => {
  test("prints unstable with fixed evidence for the finalizer self-test without calling docker", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = async (args) => {
      log.push([...args]);
      throw new Error("docker must not be called in the self-test fixture");
    };

    const res = await finalize(["--mode", "finalizer-self-test"], { recordDir: dir, runner });

    expect(log.length).toBe(0);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(res.lines.some((l) => l.includes('restart-evidence kind="restart-count"'))).toBe(true);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "cleanup-status skipped"))).toBe(true);
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("exits two without echoing the value for an unknown mode from the flag", async () => {
    const dir = tmpDir();
    const secret = "bogus-value-9f2e1";

    const res = await finalize(["--mode", secret], {
      recordDir: dir,
      runner: async () => reply(""),
    });

    expect(res.exitCode).toBe(2);
    expect(res.lines.join("\n")).not.toContain(secret);
    assertContractShape(res.lines);
  });

  test("exits two without echoing the value for an unknown mode from the environment", async () => {
    const dir = tmpDir();
    const secret = "weird-mode-value";

    const res = await finalize([], {
      recordDir: dir,
      runner: async () => reply(""),
      env: { COMPOSE_E2E_MODE: secret },
    });

    expect(res.exitCode).toBe(2);
    expect(res.lines.join("\n")).not.toContain(secret);
    assertContractShape(res.lines);
  });

  test("treats the matrix value as the normal finalize path", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize(["--mode", "matrix"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("matches the matrix mode case-insensitively like the GitHub expression comparison", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize(["--mode", "Matrix"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("matches the matrix mode from the environment case-insensitively", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
      env: { COMPOSE_E2E_MODE: "MATRIX" },
    });

    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("matches the self-test mode with surrounding whitespace like the GitHub expression comparison", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = async (args) => {
      log.push([...args]);
      throw new Error("docker must not be called in the self-test fixture");
    };

    const res = await finalize(["--mode", "finalizer-self-test "], { recordDir: dir, runner });

    expect(log.length).toBe(0);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("tears the stack down before exiting two for an unknown mode when a boot was attempted", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const log = [];
    const runner = routeRunner(log, [{ when: isDown, reply: reply("") }]);

    const res = await finalize(["--mode", "bogus-value"], { recordDir: dir, runner });

    expect(res.exitCode).toBe(2);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error unknown-mode"))).toBe(true);
    expect(log.some((c) => isDown(c.args))).toBe(true);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "cleanup-status ok"))).toBe(true);
    assertContractShape(res.lines);
  });

  test("exits two without a down call for an unknown mode when no boot was attempted", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const log = [];
    const runner = routeRunner(log, [{ when: isDown, reply: reply("") }]);

    const res = await finalize(["--mode", "bogus-value"], { recordDir: dir, runner });

    expect(res.exitCode).toBe(2);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error unknown-mode"))).toBe(true);
    expect(log.length).toBe(0);
    assertContractShape(res.lines);
  });
});

describe("finalize output contract under hostile field data", () => {
  test("keeps the prefix, quotes and escapes values, caps lines and hides never-printed fields", async () => {
    const dir = tmpDir();
    const secret = "super-secret-value";
    const hostile = "::error::injected\x1b[31m%0A${{ secrets.MY_SECRET }}";
    const spacedValue = "two words and a tab\there";
    const nonjsonMarker = "hidden-nonjson-marker-zx92q";
    const bidiValue =
      "line\u2028separator\u2029mark\u200e\u202cbidi\u007f\u0085\u061cdel\u200bzwsp\u2060wj\u{e0041}tag";
    const longMsg = "x".repeat(5000);
    const record = baseRecord({
      boot: { ...baseRecord().boot, status: bidiValue + "\r\nescaped", health: hostile },
    });
    writeRecordFile(dir, record);
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const hostileLog =
      pinoLine(50, longMsg, {
        reqId: hostile,
        req: { method: "GET", url: `/api/units?token=${secret}` },
        res: { statusCode: 500 },
        err: { message: secret },
        remoteAddress: "10.1.2.3",
        authorization: `Bearer ${secret}`,
      }) +
      pinoLine(40, "request failed", {
        url: `https://user:pass@example.com/api/units?q=${secret}`,
      }) +
      pinoLine(30, "request completed", {
        reqId: 9,
        req: { method: "GET", url: `//evil.example.com##[add-mask]x/api/units?x=${secret}` },
        res: { statusCode: 200 },
        responseTime: 3,
      }) +
      pinoLine(
        30,
        `request completed##[error]forged ${"z".repeat(5000)} ##[add-mask]x`,
        {
          reqId: 8,
          req: { method: "GET", url: "/api/units" },
          res: { statusCode: 200 },
          responseTime: 1,
        },
        LOG_TS_BDD,
      ) +
      // observable traffic in both recorded windows keeps the budget on the
      // complete-evidence path: the hostile fields above are then judged on
      // a PASS budget, not hidden behind a no-traffic rejection
      pinoLine(
        30,
        "incoming request",
        { reqId: 20, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 21, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      `raw\u000bnonjson ${nonjsonMarker}\n`;
    // a spool row whose label and location carry the legacy `##[` workflow
    // command prefix: a connection row (no status) keeps the budget on the
    // complete-evidence path
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({
        class: "connection",
        status: null,
        requestId: null,
        limiter: null,
        label: "card ##[add-mask]x helper",
        location: "http://127.0.0.1:3000/api/units##[error]forged",
      }),
    );
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A, { Name: spacedValue }))}\n`) },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A)) },
      { when: isLogs, reply: reply(hostileLog) },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ]);

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    assertContractShape(res.lines);
    const evidence = res.lines.join("\n");
    expect(evidence).not.toContain(secret);
    expect(evidence).not.toContain("user:pass");
    expect(evidence).not.toContain("evil.example.com");
    expect(evidence).toContain("${{ secrets.MY_SECRET }}");
    expect(evidence.split("\n").every((l) => !l.startsWith("::"))).toBe(true);
    expect(res.lines.every((l) => l.length <= 2000)).toBe(true);
    // values are JSON-quoted: a value holding spaces cannot forge tokens
    expect(evidence).toContain(`name="${JSON.stringify(spacedValue).slice(1, -1)}"`);
    // bidirectional and invisible characters are escaped, never raw
    expect(evidence).not.toContain("\u2028");
    expect(evidence).not.toContain("\u2029");
    expect(evidence).toContain("\\u2028");
    expect(evidence).toContain("\\u202c");
    // DEL, the C1 control range and the Arabic letter mark are escaped too
    expect(evidence).not.toContain("\u007f");
    expect(evidence).not.toContain("\u0085");
    expect(evidence).not.toContain("\u061c");
    expect(evidence).toContain("\\u007f");
    expect(evidence).toContain("\\u0085");
    expect(evidence).toContain("\\u061c");
    // zero-width spies, the word joiner and the Unicode tag range are
    // escaped as well — a hidden tag character cannot ride a value bare,
    // and a supplementary code point escapes as its real surrogate pair
    expect(evidence).not.toContain("\u200b");
    expect(evidence).not.toContain("\u2060");
    expect(evidence).not.toContain("\u{e0041}");
    expect(evidence).toContain("\\u200b");
    expect(evidence).toContain("\\u2060");
    expect(evidence).toContain("\\udb40\\udc41");
    expect(evidence).not.toContain("\\ue0041");
    // the legacy `##[` workflow-command prefix is neutralized in EVERY
    // quoted value — a log msg and a spool label/location carrying it are
    // emitted with the escape text instead, and no line holds the marker
    expect(res.lines.every((l) => !l.includes("##["))).toBe(true);
    expect(evidence).toContain("#\\u005b[error]forged");
    expect(evidence).toContain("#\\u005b[add-mask]x");
    // url fields reduce to the path after the authority, query stripped
    expect(evidence).toContain('url="/api/units"');
    // the nested Fastify shape is what is parsed: statusCode="500" exists
    // only inside the nested res object of the first fixture line
    expect(evidence).toContain('statusCode="500"');
    expect(evidence).toContain('msg="request failed"');
    // non-JSON lines are counted, never printed: the unique printable marker
    // the fixture actually contains must be absent from every emitted line
    expect(res.lines.every((l) => !l.includes(nonjsonMarker))).toBe(true);
    expect(evidence).toContain('log-nonjson-count count="1"');
    expect(evidence).toMatch(/bytes="\d+"/);
    expect(verdictValue(res.lines)).toBe("PASS");
    // the fixture's evidence is complete (traffic in both windows, intact
    // log source): the budget passes and the job exits zero — the hostile
    // fields above must never turn into a budget rejection
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    expect(res.exitCode).toBe(0);
  });
});

describe("record dir hygiene", () => {
  test("closes the descriptor of each kind check so repeated checks never exhaust the fd table", () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "events.ndjson"), "{}\n");
    for (let i = 0; i < 400; i++) {
      expect(recordFileKind(dir, "events.ndjson")).toBe("regular");
    }
    expect(recordFileKind(dir, "absent.ndjson")).toBe("absent");
  });

  test("fails closed without reading a symlinked observation record", async () => {
    const dir = tmpDir();
    const real = path.join(dir, "real-observation.json");
    writeFileSync(real, JSON.stringify(baseRecord(), null, 2));
    symlinkSync(real, path.join(dir, "observation.json"));
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ psStdout: "" }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("record-not-regular");
    // the record behind the symlink was never read: no boot facts surface
    expect(res.lines.some((l) => l.startsWith(PREFIX + "boot-checkpoint"))).toBe(false);
    assertContractShape(res.lines);
  });

  test("fails closed without reading a fifo spool file", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeStatusFile(dir, "stopped");
    expect(spawnSync("mkfifo", [path.join(dir, "events.ndjson")]).status).toBe(0);
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("spool-not-regular");
    assertContractShape(res.lines);
  });

  test("fails closed on a symlinked capture status file even when it points at a stopped status", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    const real = path.join(dir, "real-status.json");
    writeFileSync(real, `${JSON.stringify({ status: "stopped" })}\n`);
    symlinkSync(real, path.join(dir, "capture-status.json"));
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("INCONCLUSIVE");
    expect(reasonValue(res.lines)).toBe("capture-status-not-regular");
    assertContractShape(res.lines);
  });
});

describe("spooler cmdline verification", () => {
  test("accepts only this script's basename as argv[1] with the capture phase as argv[2]", () => {
    const basename = "compose-e2e-finalizer.mjs";
    expect(
      cmdlineArgvMatches(["node", `/repo/scripts/${basename}`, "capture", "--record", "/x"]),
    ).toBe(true);
    expect(cmdlineArgvMatches(["node", basename, "capture"])).toBe(true);
    // a longer name sharing the suffix is a different file, never ours
    expect(cmdlineArgvMatches(["node", `/repo/scripts/other-${basename}`, "capture"])).toBe(false);
    expect(cmdlineArgvMatches(["node", `${basename}.bak`, "capture"])).toBe(false);
    expect(cmdlineArgvMatches(["node", "/repo/scripts/elsewhere.mjs", "capture"])).toBe(false);
    expect(cmdlineArgvMatches(["node", `/repo/scripts/${basename}`, "finalize"])).toBe(false);
    expect(cmdlineArgvMatches(["node", `/repo/scripts/${basename}`])).toBe(false);
    expect(cmdlineArgvMatches(["node"])).toBe(false);
    expect(cmdlineArgvMatches(["node", "", "capture"])).toBe(false);
    expect(cmdlineArgvMatches("node\u0000x\u0000capture\u0000")).toBe(false);
  });
});

describe("capture stop handshake", () => {
  test("never signals a pid whose cmdline check fails, then terminates a verified one", async () => {
    const dir = tmpDir();
    const sleeper = spawn("sleep", ["30"]);
    try {
      expect(alive(sleeper.pid)).toBe(true);

      const unverified = await defaultCapture.stop(sleeper.pid, {
        recordDir: dir,
        boundMs: 300,
        cmdlineMatches: () => false,
      });
      expect(unverified.ok).toBe(false);
      expect(unverified.errorCode).toBe("unverified-pid");
      expect(alive(sleeper.pid), "an unverified pid must never be signaled").toBe(true);
      expect(existsSync(path.join(dir, "stop"))).toBe(true);

      const verified = await defaultCapture.stop(sleeper.pid, {
        recordDir: dir,
        boundMs: 300,
        cmdlineMatches: () => true,
      });
      expect(verified.ok).toBe(true);
      let gone = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (!alive(sleeper.pid)) {
          gone = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(gone, "a verified spooler pid gets terminated").toBe(true);
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {}
    }
  }, 15000);
});

describe("capture spooler subprocess", () => {
  function shimDir(dockerScript) {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "docker"), dockerScript, { mode: 0o755 });
    return dir;
  }

  function spoolerProcess(recordDir, extraEnv) {
    return spawn(
      process.execPath,
      [
        FINALIZER_SCRIPT,
        "capture",
        "--record",
        recordDir,
        "--until",
        new Date(Date.now() + 30000).toISOString(),
        "--project",
        "proj",
        "--service",
        "api",
      ],
      {
        env: { ...process.env, PATH: `${extraEnv.shimDir}:${process.env.PATH}`, ...extraEnv.env },
        stdio: "ignore",
      },
    );
  }

  test("caps the event spool at eight mebibytes, flags the overflow and passes the scoped docker argv", async () => {
    const dir = tmpDir();
    const argvFile = path.join(dir, "shim-argv.json");
    const shim = shimDir(
      "#!/usr/bin/env node\n" +
        'const { writeFileSync } = require("node:fs");\n' +
        "writeFileSync(process.env.FINALIZER_TEST_SHIM_ARGV, JSON.stringify(process.argv.slice(2)));\n" +
        "const chunk = Buffer.alloc(1 << 20, 0x78);\n" +
        "let n = 0;\n" +
        "const t = setInterval(() => {\n" +
        "  process.stdout.write(chunk);\n" +
        "  if (++n >= 12) { clearInterval(t); process.exit(0); }\n" +
        "}, 5);\n",
    );
    const child = spoolerProcess(dir, {
      shimDir: shim,
      env: { FINALIZER_TEST_SHIM_ARGV: argvFile },
    });

    const code = await exitCodeOf(child, 20000);

    expect(code).toBe(0);
    const size = statSync(path.join(dir, "events.ndjson")).size;
    expect(size).toBeGreaterThanOrEqual(7 * 1024 * 1024);
    expect(size).toBeLessThanOrEqual(8 * 1024 * 1024 + 1024 * 1024);
    expect(existsSync(path.join(dir, "events.ndjson.overflow"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, "capture-status.json"), "utf8")).status).toBe(
      "overflow",
    );
    const argv = JSON.parse(readFileSync(argvFile, "utf8"));
    expect(argv[0]).toBe("events");
    expect(argv).toContain("label=com.docker.compose.project=proj");
    expect(argv).toContain("label=com.docker.compose.service=api");
    expect(argv).toContain("--until");
  }, 30000);

  test("stops on the stop file, kills its docker child and records the stopped status", async () => {
    const dir = tmpDir();
    const shimPidFile = path.join(dir, "shim-pid");
    const shim = shimDir(
      "#!/usr/bin/env node\n" +
        'const { writeFileSync } = require("node:fs");\n' +
        "writeFileSync(process.env.FINALIZER_TEST_SHIM_PID, String(process.pid));\n" +
        "setInterval(() => {}, 1000);\n",
    );
    const child = spoolerProcess(dir, {
      shimDir: shim,
      env: { FINALIZER_TEST_SHIM_PID: shimPidFile },
    });

    let shimPid = null;
    const waitStart = Date.now();
    while (shimPid === null && Date.now() - waitStart < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        shimPid = Number.parseInt(readFileSync(shimPidFile, "utf8").trim(), 10);
      } catch {}
    }
    expect(Number.isInteger(shimPid)).toBe(true);

    writeFileSync(path.join(dir, "stop"), "");
    const stopWritten = Date.now();
    const code = await exitCodeOf(child, 8000);

    expect(code).toBe(0);
    expect(Date.now() - stopWritten).toBeLessThan(7000);
    expect(JSON.parse(readFileSync(path.join(dir, "capture-status.json"), "utf8")).status).toBe(
      "stopped",
    );
    let gone = false;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (!alive(shimPid)) {
        gone = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(gone, "the spooler must kill its docker child before exiting").toBe(true);
  }, 30000);
});

describe("setup phase", () => {
  test("keeps a clean setup silent when no stale evidence exists", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = routeRunner(log, [
      {
        when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
        reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
      },
    ]);
    const capture = captureFake([]);

    const res = await runPhase("setup", [], {
      recordDir: dir,
      runner,
      capture,
      sink: () => {},
      env: { GITHUB_RUN_ID: "1001", GITHUB_RUN_ATTEMPT: "3", GITHUB_JOB: "e2e-matrix" },
      now: () => WORKLOAD_CUTOFF,
    });

    // absence of stale files is silence: no evidence-error line on a clean run
    expect(res.exitCode).toBe(0);
    expect(
      res.lines.some((l) => l.startsWith(PREFIX + "evidence-error")),
      "no evidence-error on a clean setup",
    ).toBe(false);
    assertContractShape(res.lines);
  });

  test("clears stale evidence even when the compose project cannot be resolved", async () => {
    const dir = tmpDir();
    writeFileSync(path.join(dir, "memory.ndjson"), '{"utc":"stale"}\n');
    const runner = async (args) => {
      throw new Error("no docker: " + args.join(" "));
    };

    const res = await runPhase("setup", [], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
      sink: () => {},
      env: {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(existsSync(path.join(dir, "memory.ndjson"))).toBe(false);
    assertContractShape(res.lines);
  });

  test("reports an unremovable stale result file and continues setup", async () => {
    const dir = tmpDir();
    // a directory cannot be removed by a plain rmSync: the stale clear
    // fails for exactly this file
    mkdirSync(path.join(dir, "load-result.json"));
    const log = [];
    const runner = routeRunner(log, [
      {
        when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
        reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
      },
    ]);
    const capture = captureFake([]);

    const res = await runPhase("setup", [], {
      recordDir: dir,
      runner,
      capture,
      sink: () => {},
      env: { GITHUB_RUN_ID: "1001", GITHUB_RUN_ATTEMPT: "3", GITHUB_JOB: "e2e-matrix" },
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(
      res.lines.some((l) =>
        l.startsWith(`${PREFIX}evidence-error section="setup" code="stale-result-not-removed"`),
      ),
    ).toBe(true);
    // setup otherwise proceeds unchanged: the record and the spooler start
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.project).toBe("dc-reentry-unlocked");
    expect(record.captureStatus).toBe("started");
    assertContractShape(res.lines);
  });

  test("records observation start, job key and project from compose config and starts the detached spooler", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = routeRunner(log, [
      {
        when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
        reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
      },
    ]);
    const captureLog = [];
    const capture = captureFake(captureLog);

    const res = await runPhase("setup", [], {
      recordDir: dir,
      runner,
      capture,
      sink: () => {},
      env: { GITHUB_RUN_ID: "1001", GITHUB_RUN_ATTEMPT: "3", GITHUB_JOB: "e2e-matrix" },
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.observationStartUtc).toBe(WORKLOAD_CUTOFF);
    expect(record.jobKey).toEqual({ runId: "1001", runAttempt: "3", job: "e2e-matrix" });
    expect(record.project).toBe("dc-reentry-unlocked");
    expect(record.service).toBe("api");
    expect(record.bootAttempted).toBe(false);
    expect(record.captureStatus).toBe("started");
    const startCall = captureLog.find((c) => c.args[0] === process.execPath);
    expect(startCall.args[2]).toBe("capture");
    expect(startCall.args).toContain("--record");
    expect(startCall.args[startCall.args.indexOf("--record") + 1]).toBe(dir);
    expect(startCall.args).toContain("--until");
    expect(startCall.args).toContain("--project");
    expect(startCall.args[startCall.args.indexOf("--project") + 1]).toBe("dc-reentry-unlocked");
    expect(startCall.args[startCall.args.indexOf("--service") + 1]).toBe("api");
    assertContractShape(res.lines);
  });

  test("flags capture failure and still exits zero when the capture cannot start", async () => {
    const dir = tmpDir();
    const runner = routeRunner(
      [],
      [
        {
          when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
          reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
        },
      ],
    );
    const capture = {
      start: async () => ({ ok: false, errorCode: "ENOENT" }),
      stop: async () => ({ ok: true }),
    };

    const res = await runPhase("setup", [], {
      recordDir: dir,
      runner,
      capture,
      sink: () => {},
      env: {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.captureStatus).toBe("failed");
    assertContractShape(res.lines);
  });

  test("exits one when the observation record cannot be written", async () => {
    const dir = tmpDir();
    const blocker = path.join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const runner = routeRunner(
      [],
      [
        {
          when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
          reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
        },
      ],
    );

    const res = await runPhase("setup", ["--record", blocker], {
      runner,
      capture: captureFake([]),
      sink: () => {},
      env: {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(1);
    expect(res.lines.some((l) => l.includes("record-write-failed"))).toBe(true);
    assertContractShape(res.lines);
  });

  test("exits two for an unknown flag", async () => {
    const dir = tmpDir();
    const res = await runPhase("setup", ["--bogus", "x"], {
      recordDir: dir,
      runner: async () => reply(""),
      sink: () => {},
      env: {},
    });
    expect(res.exitCode).toBe(2);
    assertContractShape(res.lines);
  });

  test("clears symlinks planted at the append-target names without touching their targets", async () => {
    const dir = tmpDir();
    const runner = routeRunner(
      [],
      [
        {
          when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
          reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
        },
      ],
    );
    // files planted before setup must never redirect the spooler's or the
    // helpers' later appends: setup unlinks both names outright
    const eventsTarget = path.join(dir, "real-events-target.ndjson");
    const helperTarget = path.join(dir, "real-helper-target.ndjson");
    writeFileSync(eventsTarget, "target-events\n");
    writeFileSync(helperTarget, "target-helper\n");
    symlinkSync(eventsTarget, path.join(dir, "events.ndjson"));
    symlinkSync(helperTarget, path.join(dir, HELPER_FAILURES_FILE));

    const res = await runPhase("setup", ["--record", dir], {
      runner,
      capture: captureFake([]),
      sink: () => {},
      env: { COMPOSE_PROJECT_NAME: "dc-reentry-unlocked" },
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    // both planted links are gone from the record dir
    expect(existsSync(path.join(dir, "events.ndjson"))).toBe(false);
    expect(existsSync(path.join(dir, HELPER_FAILURES_FILE))).toBe(false);
    // neither write ever reached through a link: the targets are untouched
    expect(readFileSync(eventsTarget, "utf8")).toBe("target-events\n");
    expect(readFileSync(helperTarget, "utf8")).toBe("target-helper\n");
  });

  test("replaces a symlinked record directory with a real mode-0700 directory before writing", async () => {
    const dir = tmpDir();
    const victim = path.join(dir, "victim");
    mkdirSync(victim);
    const planted = path.join(dir, "planted-record");
    symlinkSync(victim, planted);
    const runner = routeRunner(
      [],
      [
        {
          when: (args) => args[0] === "docker" && args[1] === "compose" && args[2] === "config",
          reply: reply(JSON.stringify({ name: "dc-reentry-unlocked" }) + "\n"),
        },
      ],
    );

    const res = await runPhase("setup", ["--record", planted], {
      runner,
      capture: captureFake([]),
      sink: () => {},
      env: { COMPOSE_PROJECT_NAME: "dc-reentry-unlocked" },
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    // the record path is a real directory now, not a link
    const st = lstatSync(planted);
    expect(st.isSymbolicLink()).toBe(false);
    expect(st.isDirectory()).toBe(true);
    expect(st.mode & 0o777).toBe(0o700);
    // the victim directory setup would have written through stays empty
    expect(readdirSync(victim)).toEqual([]);
    // and the observation record landed in the recreated directory
    expect(existsSync(path.join(planted, "observation.json"))).toBe(true);
  });
});

describe("up phase", () => {
  test("marks boot attempted with a timestamp before spawning compose up", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const seenDuringSpawn = [];
    const runner = async (args) => {
      if (isUp(args)) {
        seenDuringSpawn.push(JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8")));
        return reply("");
      }
      throw new Error("unexpected command: " + args.join(" "));
    };

    const res = await runPhase("up", [], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(seenDuringSpawn[0].bootAttempted).toBe(true);
    expect(seenDuringSpawn[0].bootAttemptUtc).toBe(WORKLOAD_CUTOFF);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.bootExitCode).toBe(0);
  });

  test("propagates the compose up exit code and still records it", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const runner = async (args) =>
      isUp(args) ? reply("", { code: 7 }) : Promise.reject(new Error("unexpected"));

    const res = await runPhase("up", [], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(7);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.bootExitCode).toBe(7);
  });

  test("exits one when no observation record exists", async () => {
    const dir = tmpDir();
    const res = await runPhase("up", [], {
      recordDir: dir,
      runner: async () => reply(""),
      sink: () => {},
    });
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });
});

describe("checkpoint phase", () => {
  test("records and prints the boot checkpoint for the running api container", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const log = [];
    const runner = routeRunner(log, [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: (a) => isInspect(a, ID_A), reply: reply(inspectJson(ID_A)) },
    ]);

    const res = await runPhase("checkpoint", [], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "boot-checkpoint id="))).toBe(true);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.boot.id).toBe(ID_A);
    expect(record.boot.restartCount).toBe(0);
    expect(record.boot.health).toBe("healthy");
    assertContractShape(res.lines);
  });

  test("exits one when no api container can be identified", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ bootAttempted: false, boot: null }));
    const runner = routeRunner([], [{ when: isPs, reply: reply("") }]);

    const res = await runPhase("checkpoint", [], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });
});

describe("workload phase", () => {
  function workloadRunner(log, outcome) {
    return async (args, opts = {}) => {
      log.push({ args: [...args], opts: { ...opts } });
      return typeof outcome === "function" ? outcome() : outcome;
    };
  }

  test("records the suite window markers around the child and propagates a zero exit", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const sinkLines = [];
    let sinkLengthAtSpawn = -1;
    let sinkLengthAtClose = -1;
    let recordAtSpawn = null;
    const runner = async (args, opts) => {
      log.push({ args: [...args], opts: { ...opts } });
      // the START marker must already be persisted when the child spawns,
      // exactly like the up phase's boot-attempt mark
      recordAtSpawn = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
      sinkLengthAtSpawn = sinkLines.length;
      return reply("");
    };
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:42:00.000Z"];

    const res = await runPhase(
      "workload",
      ["--name", "bdd", "--", "xvfb-run", "-a", "pnpm", "-C", "apps/web", "e2e:bdd:ci"],
      {
        recordDir: dir,
        runner,
        sink: (line) => sinkLines.push(line),
        now: () => times.shift() ?? WORKLOAD_CUTOFF,
      },
    );
    sinkLengthAtClose = sinkLines.length;

    expect(res.exitCode).toBe(0);
    expect(recordAtSpawn.windows).toEqual([{ name: "bdd", startUtc: "2026-03-01T11:40:00.000Z" }]);
    expect(sinkLines[sinkLengthAtSpawn - 1]).toBe(
      `${PREFIX}window-start name="bdd" utc="2026-03-01T11:40:00.000Z"`,
    );
    expect(sinkLines.at(-1)).toBe(
      `${PREFIX}window-end name="bdd" utc="2026-03-01T11:42:00.000Z" exit="0"`,
    );
    expect(sinkLengthAtClose).toBeGreaterThan(sinkLengthAtSpawn);
    const call = log[0];
    expect(call.args).toEqual(["xvfb-run", "-a", "pnpm", "-C", "apps/web", "e2e:bdd:ci"]);
    expect(call.opts.deadlineMs).toBe(null);
    expect(call.opts.inheritStdio).toBe(true);
    expect(call.opts.env.COMPOSE_E2E_HELPER_FAILURES).toBe(path.join(dir, HELPER_FAILURES_FILE));
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows).toEqual([
      {
        name: "bdd",
        startUtc: "2026-03-01T11:40:00.000Z",
        endUtc: "2026-03-01T11:42:00.000Z",
        exitCode: 0,
      },
    ]);
    assertContractShape(res.lines);
  });

  test("propagates a nonzero child exit and still records the window end", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const runner = workloadRunner(log, reply("", { code: 7 }));

    const res = await runPhase("workload", ["--name", "spec", "--", "pnpm", "e2e:ci"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(7);
    expect(
      res.lines.some((l) => l.includes('window-end name="spec"') && l.includes('exit="7"')),
    ).toBe(true);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows[0].exitCode).toBe(7);
    assertContractShape(res.lines);
  });

  test("a second run of the same window name closes its own window, never an earlier interrupted one", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({
        windows: [{ name: "bdd", startUtc: "2026-03-01T11:30:00.000Z" }],
      }),
    );
    const log = [];
    const runner = workloadRunner(log, reply(""));
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:41:00.000Z"];

    const res = await runPhase("workload", ["--name", "bdd", "--", "pnpm", "e2e:bdd:ci"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    // the earlier interrupted window keeps its interrupted shape — the new
    // run's end marker lands on the window this run pushed, not on the
    // first same-named window the record still holds
    expect(record.windows[0]).toEqual({ name: "bdd", startUtc: "2026-03-01T11:30:00.000Z" });
    expect(record.windows[1]).toEqual({
      name: "bdd",
      startUtc: "2026-03-01T11:40:00.000Z",
      endUtc: "2026-03-01T11:41:00.000Z",
      exitCode: 0,
    });
    assertContractShape(res.lines);
  });

  test("maps a signal death to a nonzero exit and records the signal on the window end", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const runner = workloadRunner(log, {
      code: -1,
      stdout: "",
      stderr: "",
      timedOut: false,
      overflow: false,
      signal: "SIGTERM",
    });

    const res = await runPhase("workload", ["--name", "spec", "--", "pnpm", "e2e:ci"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).not.toBe(0);
    expect(res.lines.some((l) => l.includes('signal="SIGTERM"'))).toBe(true);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows[0].signal).toBe("SIGTERM");
    assertContractShape(res.lines);
  });

  test("runs the child unblocked when the window name is invalid and never records the window", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const runner = workloadRunner(log, reply(""));

    const res = await runPhase("workload", ["--name", "Bogus!", "--", "pnpm", "e2e:ci"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error name-invalid"))).toBe(true);
    expect(log).toHaveLength(1);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows).toEqual([]);
    assertContractShape(res.lines);
  });

  test("still runs the child and emits a fixed diagnostic when the record is missing", async () => {
    const dir = tmpDir();
    const log = [];
    const runner = workloadRunner(log, reply(""));

    const res = await runPhase("workload", ["--name", "bdd", "--", "pnpm", "e2e:bdd:ci"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "record-missing phase="))).toBe(true);
    expect(log).toHaveLength(1);
    assertContractShape(res.lines);
  });

  test("resolves the record directory from the flag so the spool path matches", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const runner = async (args, opts = {}) => {
      log.push({ args: [...args], opts: { ...opts } });
      return reply("");
    };

    const res = await runPhase(
      "workload",
      ["--record", dir, "--name", "bdd", "--", "pnpm", "e2e:bdd:ci"],
      { runner, sink: () => {}, now: () => WORKLOAD_CUTOFF },
    );

    expect(res.exitCode).toBe(0);
    expect(log[0].opts.env.COMPOSE_E2E_HELPER_FAILURES).toBe(path.join(dir, HELPER_FAILURES_FILE));
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows).toHaveLength(1);
    assertContractShape(res.lines);
  });

  test("exits two and runs nothing when no child command follows the separator", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const log = [];
    const runner = workloadRunner(log, reply(""));

    const res = await runPhase("workload", ["--name", "bdd", "--"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(2);
    expect(log).toHaveLength(0);
    assertContractShape(res.lines);
  });

  test("exits two for an unknown flag in the workload head", async () => {
    const dir = tmpDir();
    const res = await runPhase("workload", ["--bogus", "x", "--", "pnpm", "e2e:ci"], {
      recordDir: dir,
      runner: workloadRunner([], reply("")),
      sink: () => {},
    });
    expect(res.exitCode).toBe(2);
    assertContractShape(res.lines);
  });

  test("reports a signal death as a nonzero code with the signal name", async () => {
    const result = await defaultRunner(["node", "-e", "process.kill(process.pid, 'SIGTERM')"], {
      deadlineMs: 5000,
    });

    expect(result.code).toBe(-1);
    expect(result.signal).toBe("SIGTERM");
  }, 10000);
});

describe("workload signal forwarding (process level)", () => {
  test("a SIGTERM aimed at the wrapper kills the child and lands on the recorded window", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const child = spawn(
      process.execPath,
      [
        FINALIZER_SCRIPT,
        "workload",
        "--record",
        dir,
        "--name",
        "sig",
        "--",
        process.execPath,
        "-e",
        "console.log('child-pid', process.pid); setInterval(() => {}, 60000);",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    let childPid = null;
    try {
      // wait until the wrapper printed window-start and the suite child
      // announced its pid, then signal the wrapper
      await new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const poll = () => {
          if (
            stdout.includes(`${PREFIX}window-start name="sig"`) &&
            /child-pid (\d+)/.test(stdout)
          ) {
            resolve();
            return;
          }
          if (Date.now() - startedAt > 10000) {
            reject(new Error(`window-start never appeared. stderr: ${stderr}`));
            return;
          }
          setTimeout(poll, 50);
        };
        poll();
      });
      const pidMatch = stdout.match(/child-pid (\d+)/);
      expect(pidMatch, "the suite child printed its own pid").not.toBeNull();
      childPid = Number.parseInt(pidMatch[1], 10);

      child.kill("SIGTERM");
      const wrapperExit = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`wrapper did not exit. stdout: ${stdout}`));
        }, 10000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.once("error", reject);
      });

      // the wrapper propagates the killed child as a nonzero exit
      expect(wrapperExit).not.toBe(0);
      expect(stdout).toMatch(/window-end name="sig"[^\n]*signal="SIGTERM"/);
      // the forwarded signal really killed the suite child
      expect(alive(childPid), "the suite child is dead").toBe(false);
      const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
      expect(record.windows).toHaveLength(1);
      expect(record.windows[0].name).toBe("sig");
      expect(record.windows[0].endUtc).toEqual(expect.any(String));
      expect(Number.isFinite(Date.parse(record.windows[0].endUtc))).toBe(true);
      expect(record.windows[0].signal).toBe("SIGTERM");
    } finally {
      // a failing assertion must never orphan the suite child or the wrapper
      if (childPid !== null && alive(childPid)) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {}
      }
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, 20000);
});

describe("request budget gate", () => {
  /** A log window holding one throttled request: incoming, rejection, 429 completion. */
  function rejectedRequestLog(reqId) {
    // observable traffic in the bdd window keeps the no-traffic check out of
    // the way so the assertion lands on the rejection itself
    return (
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(
        30,
        "request rejected",
        {
          reqId,
          err: { type: "Error", message: "Rate limit exceeded, retry in 59s", statusCode: 429 },
        },
        LOG_TS,
      ) +
      pinoLine(
        30,
        "request completed",
        {
          reqId,
          req: { method: "GET", url: "/api/units" },
          res: { statusCode: 429 },
          responseTime: 2,
        },
        LOG_TS,
      )
    );
  }

  /** A log window holding one mapped client error: incoming, rejection, completion. */
  function mappedClientErrorPair(status) {
    return (
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 20, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request rejected", {
        reqId: 20,
        err: { type: "Error", message: "body validation failed", statusCode: status },
      }) +
      pinoLine(30, "request completed", {
        reqId: 20,
        req: { method: "GET", url: "/api/units" },
        res: { statusCode: status },
        responseTime: 3,
      })
    );
  }

  test("passes the request budget on complete windows with traffic in both suites", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="complete"');
    const traffic = res.lines.filter((l) => l.startsWith(PREFIX + "budget-traffic "));
    expect(traffic.some((l) => l.includes('name="bdd"') && l.includes('incoming="1"'))).toBe(true);
    expect(traffic.some((l) => l.includes('name="spec"') && l.includes('incoming="1"'))).toBe(true);
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('incoming="2"');
    assertContractShape(res.lines);
  });

  test("reports a coverage gap when a suite window was never recorded", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [baseRecord().windows[0]] }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-gap");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="gap"');
    assertContractShape(res.lines);
  });

  test("reports skipped-after-failure when the earlier suite window exited nonzero", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [{ ...baseRecord().windows[0], exitCode: 7 }] }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-skipped-after-failure");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="skipped-after-failure"');
    const windowLine = res.lines.find((l) => l.startsWith(PREFIX + "budget-window "));
    expect(windowLine).toContain('exit="7"');
    assertContractShape(res.lines);
  });

  test("reports interrupted when a suite window has a start but no end", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({
        windows: [
          baseRecord().windows[0],
          { name: "spec", startUtc: LOG_TS_BDD, endUtc: null, exitCode: null },
        ],
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-interrupted");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="interrupted"');
    assertContractShape(res.lines);
  });

  test("fails nonzero on a server rate-limit rejection with its completion and no helper error", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: rejectedRequestLog("req-429-1") }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(res.lines.some((l) => l.includes('reason="server-429-completions"'))).toBe(true);
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('completions429="1"');
    expect(counts).toContain('rejections429="1"');
    expect(counts).toContain('pairs429="1"');
    expect(counts).toContain('helperFailures="0"');
    const rejection = res.lines.find((l) => l.includes('budget-record source="rejection"'));
    expect(rejection).toContain('statusCode="429"');
    expect(rejection).toContain('reqId="req-429-1"');
    const completion = res.lines.find((l) => l.includes('budget-record source="completion"'));
    expect(completion).toContain('statusCode="429"');
    assertContractShape(res.lines);
  });

  test("fails the job on a persisted helper 429 whose later retry passed while the server log stays clean", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, HELPER_FAILURES_FILE), helperFailureLine());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // the first attempt's 429 persists in the spool even though the retry
    // passed: the gate must fail the job on the recorded first attempt
    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-429");
    const helper = res.lines.find((l) => l.startsWith(PREFIX + "budget-helper "));
    expect(helper).toContain('class="http"');
    expect(helper).toContain('status="429"');
    // the helper record's time rides the line so it can be joined against
    // the server-side request records
    expect(helper).toContain(`utc="${LOG_TS}"`);
    expect(helper).toContain('serverMatch="none"');
    expect(helper).toContain('limiterLimit="100000"');
    expect(helper).toContain('limiterRetryAfter="59"');
    assertContractShape(res.lines);
  });

  test("joins a helper 429 to the server completion and rejection by request id", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({
        requestId: "req-429-1",
        limiter: { limit: 100000, remaining: 0, reset: 42, retryAfter: 42 },
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: rejectedRequestLog("req-429-1") }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    const helper = res.lines.find((l) => l.startsWith(PREFIX + "budget-helper "));
    expect(helper).toContain('requestId="req-429-1"');
    expect(helper).toContain('serverMatch="joined"');
    expect(helper).toContain('limiterLimit="100000"');
    expect(helper).toContain('limiterRemaining="0"');
    expect(helper).toContain('limiterRetryAfter="42"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helper429="1"');
    expect(counts).toContain('helper429Matched="1"');
    assertContractShape(res.lines);
  });

  test("caps the budget-helper lines at the sample cap and counts the omitted remainder", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      Array.from({ length: 25 }, (_, i) =>
        helperFailureLine({ label: `card helper ${i + 1}`, requestId: `helper-429-${i + 1}` }),
      ).join(""),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    const helperLines = res.lines.filter((l) => l.startsWith(PREFIX + "budget-helper "));
    expect(helperLines.length).toBe(20);
    const omitted = res.lines.find((l) => l.startsWith(PREFIX + "budget-helper-omitted "));
    expect(omitted).toContain('count="5"');
    // the total stays honest: every failure is counted even when not printed
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperFailures="25"');
    // the sample cap never softens the gate: 25 persisted helper 429s still
    // reject the budget and fail the job
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-429");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("fails closed when the api log collection is truncated", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));
    const original = runner;
    const overflowing = async (args, opts) => {
      const result = await original(args, opts);
      if (isLogs(args)) return { ...result, overflow: true };
      return result;
    };

    const res = await finalize([], {
      recordDir: dir,
      runner: overflowing,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("incomplete-logs");
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toBeDefined();
    assertContractShape(res.lines);
  });

  test("fails closed on a request completion whose status is not an integer", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const stringStatus =
      pinoLine(
        30,
        "incoming request",
        { reqId: 12, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(30, "request completed", {
        reqId: 12,
        req: { method: "GET", url: "/api/units" },
        res: { statusCode: "429" },
        responseTime: 1,
      });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: stringStatus }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("malformed-records");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="1"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('completions="0"');
    assertContractShape(res.lines);
  });

  test("counts a rate-limited rejection without a numeric status as a 429 rejection", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const codeOnly =
      pinoLine(
        30,
        "incoming request",
        { reqId: "req-rl-1", req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 11, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request rejected", { reqId: "req-rl-1", err: { code: "rate-limited" } });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: codeOnly }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("server-rejections");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="0"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('rejections429="1"');
    const rejection = res.lines.find((l) => l.includes('budget-record source="rejection"'));
    expect(rejection).toContain('reqId="req-rl-1"');
    expect(rejection).toContain('statusCode="none"');
    assertContractShape(res.lines);
  });

  test("passes the budget when a mapped client-error rejection carries a 400 status", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: mappedClientErrorPair(400) }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // a 400 validation failure logs "request rejected" at info with an
    // integer status: a VALID record, counted informationally, never a
    // malformed-records problem
    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="0"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('rejections429="0"');
    expect(counts).toContain('rejectionsOther="1"');
    assertContractShape(res.lines);
  });

  test("passes the budget when a mapped client-error rejection carries a 404 status", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: mappedClientErrorPair(404) }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="0"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('rejectionsOther="1"');
    assertContractShape(res.lines);
  });

  test("fails closed on a rejection with neither an integer status nor the rate-limited code", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const bare =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 21, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request rejected", { reqId: 21, err: { type: "Error", message: "boom" } });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: bare }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("malformed-records");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="1"');
    assertContractShape(res.lines);
  });

  test("counts a rejection whose msg carries trailing whitespace as a 429 rejection", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const trailingSpace =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 13, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request rejected ", {
        reqId: 13,
        err: { type: "Error", message: "Rate limit exceeded, retry in 59s", statusCode: 429 },
      });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: trailingSpace }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // framing whitespace must not hide a record from its classification:
    // the rejection counts as a 429 rejection even with no completion record
    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("server-rejections");
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('rejections429="1"');
    assertContractShape(res.lines);
  });

  test("fails closed on a truncated json payload line in the api log", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const truncated =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 11, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      `2026-03-01T11:35:00.000Z {"level":30,"msg":"request compl`;
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: truncated }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("malformed-records");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('nonjson="1"');
    expect(logs).toContain('malformed="1"');
    assertContractShape(res.lines);
  });

  test("classifies a completion whose msg carries trailing whitespace, and its 429 with it", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const trailingSpace =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 12, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request completed ", {
        reqId: 12,
        req: { method: "GET", url: "/api/units" },
        res: { statusCode: 429 },
        responseTime: 1,
      });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: trailingSpace }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // framing whitespace around the message must not hide the record from
    // its classification: the completion counts, and its 429 counts as a 429
    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("server-429-completions");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="0"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('completions="1"');
    expect(counts).toContain('completions429="1"');
    assertContractShape(res.lines);
  });

  test("counts a json payload with leading whitespace before a truncated object as malformed", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const indentedTruncated =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "incoming request",
        { reqId: 11, req: { method: "GET", url: "/api/units" } },
        LOG_TS,
      ) +
      `2026-03-01T11:35:00.000Z   {"level":30,"msg":"request compl`;
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: indentedTruncated }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // the trimmed payload looks like JSON but does not parse: counted
    // fail-closed as malformed, not as a plain non-JSON line
    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("malformed-records");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('malformed="1"');
    assertContractShape(res.lines);
  });

  test("counts a plain non-json warning line as nonjson only, never as malformed evidence", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const nodeWarning = "(node:1) [DEP0060] DeprecationWarning: something an operator would see\n";
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() + nodeWarning }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const logs = res.lines.find((l) => l.startsWith(PREFIX + "logs "));
    expect(logs).toContain('nonjson="2"');
    expect(logs).toContain('malformed="0"');
    assertContractShape(res.lines);
  });

  test("reports incomplete logs before any 429 finding when both are present", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: rejectedRequestLog("req-429-1") }));
    const original = runner;
    const overflowing = async (args, opts) => {
      const result = await original(args, opts);
      if (isLogs(args)) return { ...result, overflow: true };
      return result;
    };

    const res = await finalize([], {
      recordDir: dir,
      runner: overflowing,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("incomplete-logs");
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('completions429="1"');
    assertContractShape(res.lines);
  });

  test("fails the budget when a recorded window holds no request traffic", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    // incoming traffic only inside the bdd window: the spec window stays empty
    const bddOnlyTraffic =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) +
      pinoLine(
        30,
        "request completed",
        {
          reqId: 10,
          req: { method: "GET", url: "/api/units" },
          res: { statusCode: 200 },
          responseTime: 5,
        },
        LOG_TS_BDD,
      );
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: bddOnlyTraffic }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("no-traffic");
    const traffic = res.lines.filter((l) => l.startsWith(PREFIX + "budget-traffic "));
    expect(traffic.some((l) => l.includes('name="spec"') && l.includes('incoming="0"'))).toBe(true);
    assertContractShape(res.lines);
  });

  test("drops a window with an invalid name from the record read and counts it", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({
        windows: [
          ...baseRecord().windows,
          { name: "Bogus!", startUtc: LOG_TS_BDD, endUtc: LOG_TS, exitCode: 0 },
        ],
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // the hostile name never reaches a budget-window line, and the drop is
    // counted on its own fixed line
    const windowNames = res.lines
      .filter((l) => l.startsWith(PREFIX + "budget-window "))
      .map((l) => l.match(/name="([^"]*)"/)?.[1]);
    expect(windowNames).toEqual(["bdd", "spec"]);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "budget-window-invalid "))).toBe(true);
    expect(res.lines.find((l) => l.startsWith(PREFIX + "budget-window-invalid "))).toContain(
      'count="1"',
    );
    // the valid windows still pass the gate untouched
    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("rejects a duplicated suite window as window-duplicate", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({
        windows: [
          ...baseRecord().windows,
          {
            name: "bdd",
            startUtc: "2026-03-01T11:36:00.000Z",
            endUtc: "2026-03-01T11:38:00.000Z",
            exitCode: 0,
          },
        ],
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-duplicate");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="duplicate"');
    const duplicate = res.lines.find((l) => l.startsWith(PREFIX + "budget-window-duplicate "));
    expect(duplicate).toContain('count="1"');
    assertContractShape(res.lines);
  });

  test("rejects a window whose start equals its end as window-invalid", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({
        windows: [
          baseRecord().windows[0],
          { name: "spec", startUtc: LOG_TS_BDD, endUtc: LOG_TS_BDD, exitCode: 0 },
        ],
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-invalid");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('status="invalid"');
    assertContractShape(res.lines);
  });

  test("a record holding fifty windows still attributes traffic to at most the two expected ranges", async () => {
    const dir = tmpDir();
    const filler = Array.from({ length: 48 }, (_, i) => ({
      name: `w${i}`,
      startUtc: "2026-03-01T11:36:00.000Z",
      endUtc: "2026-03-01T11:37:00.000Z",
      exitCode: 0,
    }));
    writeRecordFile(dir, baseRecord({ windows: [...baseRecord().windows, ...filler] }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // the scan's traffic map holds only the expected suites, and the two
    // real windows keep their own traffic — the 48 extra record entries
    // never multiply the per-line attribution work
    const traffic = res.lines.filter((l) => l.startsWith(PREFIX + "budget-traffic "));
    expect(traffic).toHaveLength(2);
    expect(traffic.some((l) => l.includes('name="bdd"') && l.includes('incoming="1"'))).toBe(true);
    expect(traffic.some((l) => l.includes('name="spec"') && l.includes('incoming="1"'))).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("caps the budget-window lines at the sample cap and counts the omitted remainder", async () => {
    const dir = tmpDir();
    const filler = Array.from({ length: 25 }, (_, i) => ({
      name: `w${i}`,
      startUtc: "2026-03-01T11:36:00.000Z",
      endUtc: "2026-03-01T11:37:00.000Z",
      exitCode: 0,
    }));
    writeRecordFile(dir, baseRecord({ windows: filler }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    const windowLines = res.lines.filter((l) => l.startsWith(PREFIX + "budget-window "));
    expect(windowLines).toHaveLength(20);
    const omitted = res.lines.find((l) => l.startsWith(PREFIX + "budget-window-omitted "));
    expect(omitted).toContain('count="5"');
    assertContractShape(res.lines);
  });

  test("rejects a helper http row without a status as an invalid spool line", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, HELPER_FAILURES_FILE), helperFailureLine({ status: null }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-lines-invalid");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="1"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperFailures="0"');
    assertContractShape(res.lines);
  });

  test("rejects a helper connection row that carries a status as an invalid spool line", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({ class: "connection", status: 429 }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-lines-invalid");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="1"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperConnection="0"');
    assertContractShape(res.lines);
  });

  test("rejects a helper connection row whose status is a non-integer number", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({ class: "connection", status: 200.5 }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    // a connection row is valid only when the status is literally absent:
    // a present-but-non-integer value makes the whole line invalid
    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-lines-invalid");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="1"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperConnection="0"');
    assertContractShape(res.lines);
  });

  test("rejects a helper connection row whose status is a string", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({ class: "connection", status: "429" }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-lines-invalid");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="1"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperConnection="0"');
    assertContractShape(res.lines);
  });

  test("counts a helper connection row without any status field as a valid connection failure", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({ class: "connection", status: undefined }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="0"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperConnection="1"');
    assertContractShape(res.lines);
  });

  test("caps each log histogram at a thousand entries total while the counts still sum to the scan", () => {
    const traffic =
      pinoLine(
        30,
        "incoming request",
        { reqId: 10, req: { method: "GET", url: "/api/units" } },
        LOG_TS_BDD,
      ) + pinoLine(30, "server listening", { reqId: 1 });
    const distinctMsgs = Array.from({ length: 5000 }, (_, i) =>
      pinoLine(30, `unique message ${i}`, { reqId: 100 + i }),
    ).join("");
    const scan = scanLogText(traffic + distinctMsgs);

    // the cardinality cap holds on every histogram: ordinary keys plus the
    // fixed overflow key never exceed a thousand entries in the map itself
    expect(scan.msgCounts.size).toBeLessThanOrEqual(1000);
    expect(scan.levelCounts.size).toBeLessThanOrEqual(1000);
    expect(scan.statusCounts.size).toBeLessThanOrEqual(1000);
    // and the counts never lose a line: everything counted somewhere
    let msgSum = 0;
    for (const n of scan.msgCounts.values()) msgSum += n;
    expect(msgSum).toBe(scan.structuredCount);
    expect(scan.totalLines).toBe(5002);
  });

  test("counts RFC3339Nano docker timestamps toward the window they fall in", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    // Docker's log encoder prints RFC3339Nano timestamps: a 9-digit fraction,
    // and a fraction trimmed of its trailing zeros — both must reach the
    // window traffic the budget gate counts
    const nanoTraffic =
      `2026-03-01T11:35:00.123456789Z ${JSON.stringify({
        level: 30,
        msg: "incoming request",
        reqId: 30,
        req: { method: "GET", url: "/api/units" },
      })}\n` +
      `2026-03-01T11:33:00.5Z ${JSON.stringify({
        level: 30,
        msg: "incoming request",
        reqId: 31,
        req: { method: "GET", url: "/api/units" },
      })}\n`;
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() + nanoTraffic }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    const traffic = res.lines.filter((l) => l.startsWith(PREFIX + "budget-traffic "));
    expect(traffic.some((l) => l.includes('name="bdd"') && l.includes('incoming="2"'))).toBe(true);
    expect(traffic.some((l) => l.includes('name="spec"') && l.includes('incoming="2"'))).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("reports the diagnostic mode without enforcement while the stability verdict still governs", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, HELPER_FAILURES_FILE), helperFailureLine());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: rejectedRequestLog("req-429-1") }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    // rejections are reported, never enforced: the exit follows stability only
    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("REPORTED");
    expect(budgetReasonValue(res.lines)).toBe("diagnostic-mode");
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('completions429="1"');
    expect(counts).toContain('helper429="1"');
    // 429 findings are never incompleteness: the diagnostic verdict carries
    // no problems= list when only rate-limit findings are present
    const budget = res.lines.find((l) => l.startsWith(PREFIX + "budget-verdict "));
    expect(budget).toContain('complete="true"');
    expect(budget).not.toContain("problems=");
    assertContractShape(res.lines);
  });

  test("the diagnostic mode still reports partial sources as incomplete instead of a clean report", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));
    const original = runner;
    const overflowing = async (args, opts) => {
      const result = await original(args, opts);
      if (isLogs(args)) return { ...result, overflow: true };
      return result;
    };

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner: overflowing,
      capture: captureFake([]),
    });

    // the truncated log source makes the diagnostic counts partial: the
    // REPORTED verdict must carry that fact, and the exit still follows
    // stability alone (PASS here, so the job exits zero)
    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("PASS");
    const budget = res.lines.find((l) => l.startsWith(PREFIX + "budget-verdict "));
    expect(budget).toContain("REPORTED");
    expect(budget).toContain("reason=");
    expect(budget).toContain('complete="false"');
    expect(budget).toContain('problems="incomplete-logs"');
    assertContractShape(res.lines);
  });

  test("the diagnostic mode reports a clean evidence set as complete", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(0);
    const budget = res.lines.find((l) => l.startsWith(PREFIX + "budget-verdict "));
    expect(budget).toContain("REPORTED");
    expect(budget).toContain('complete="true"');
    expect(budget).not.toContain("problems=");
    assertContractShape(res.lines);
  });

  test("still fails unstable in the diagnostic mode", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ boot: { ...baseRecord().boot, restartCount: 1 } }));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(budgetVerdictValue(res.lines)).toBe("REPORTED");
    assertContractShape(res.lines);
  });

  test("counts invalid helper lines and still reports the readable ones", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({ class: "connection", status: null, requestId: null, limiter: null }) +
        "not-json-at-all\n" +
        JSON.stringify({ schema: 2, label: "" }) +
        "\n",
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-lines-invalid");
    const helpers = res.lines.find((l) => l.startsWith(PREFIX + "budget-helpers "));
    expect(helpers).toContain('invalid="2"');
    const counts = res.lines.find((l) => l.startsWith(PREFIX + "budget-counts "));
    expect(counts).toContain('helperFailures="1"');
    expect(counts).toContain('helperConnection="1"');
    assertContractShape(res.lines);
  });

  test("fails closed without reading a symlinked helper failure file", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const real = path.join(dir, "real-helper.ndjson");
    writeFileSync(real, helperFailureLine());
    symlinkSync(real, path.join(dir, HELPER_FAILURES_FILE));
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("helper-failures-incomplete");
    assertContractShape(res.lines);
  });

  test("prints only allowlisted quoted fields for hostile helper and log data", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const hostileLabel = 'card "::error::injected" helper\nsecond line';
    writeFileSync(
      path.join(dir, HELPER_FAILURES_FILE),
      helperFailureLine({
        label: hostileLabel,
        requestId: "::warning::forged\nid",
        limiter: { limit: -5, remaining: "abc", reset: 9999999999, retryAfter: 0 },
      }),
    );
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const hostileThrottle =
      pinoLine(
        30,
        "incoming request",
        { reqId: "::error::evil", req: { method: "GET", url: "/api/units?token=x" } },
        LOG_TS,
      ) +
      pinoLine(
        30,
        "request completed",
        {
          reqId: "::error::evil",
          req: { method: "GET", url: "/api/units" },
          res: { statusCode: 429 },
          responseTime: 1,
        },
        LOG_TS,
      );
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: hostileThrottle }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    assertContractShape(res.lines);
    const evidence = res.lines.join("\n");
    // the hostile request id never validated, so nothing joined or echoed
    expect(evidence).not.toContain("::warning::forged");
    expect(evidence).toContain('requestId="none"');
    expect(evidence).toContain('serverMatch="none"');
    // only validated limiter numerics survive: negatives, words and overflow
    // sized values are dropped
    const helper = res.lines.find((l) => l.startsWith(PREFIX + "budget-helper "));
    expect(helper).not.toContain("limiterLimit=");
    expect(helper).not.toContain("limiterRemaining=");
    expect(helper).not.toContain("limiterReset=");
    expect(helper).toContain('limiterRetryAfter="0"');
    // the hostile label is printed only inside a quoted, escaped value
    const helperLine = res.lines.find((l) => l.startsWith(PREFIX + "budget-helper "));
    expect(helperLine).toContain('label="card \\"::error::injected\\" helper\\nsecond line"');
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(res.lines.every((l) => !l.startsWith("::"))).toBe(true);
  });

  test("emits the budget evidence before the stability verdict and the cleanup line", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    const budgetIndex = res.lines.findIndex((l) => l.startsWith(PREFIX + "budget-verdict "));
    const verdictIndex = res.lines.findIndex((l) => l.startsWith(PREFIX + "verdict "));
    const cleanupIndex = res.lines.findIndex((l) => l.startsWith(PREFIX + "cleanup-status "));
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(budgetIndex).toBeLessThan(verdictIndex);
    expect(verdictIndex).toBeLessThan(cleanupIndex);
    assertContractShape(res.lines);
  });

  test("marks the budget not applicable when no boot was attempted", async () => {
    const dir = tmpDir();
    writeRecordFile(
      dir,
      baseRecord({ bootAttempted: false, boot: null, capturePid: undefined, windows: [] }),
    );
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ psStdout: "" }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(res.exitCode).toBe(0);
    expect(verdictValue(res.lines)).toBe("NOT_ATTEMPTED");
    expect(budgetLine(res.lines)).toBe(`${PREFIX}budget-verdict not-applicable`);
    assertContractShape(res.lines);
  });

  test("joins a budget-record sample to the matching incoming request's method and url", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: rejectedRequestLog("req-429-1") }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    // the rejection/completion log lines carry no req.method/req.url; the
    // join supplies them from the incoming record with the same reqId. The
    // diagnostic mode keeps the run green so the join itself is what the
    // assertions land on.
    expect(res.exitCode).toBe(0);
    expect(budgetVerdictValue(res.lines)).toBe("REPORTED");
    const completion = res.lines.find((l) => l.includes('budget-record source="completion"'));
    expect(completion).toContain('method="GET"');
    expect(completion).toContain('url="/api/units"');
    const rejection = res.lines.find((l) => l.includes('budget-record source="rejection"'));
    expect(rejection).toContain('method="GET"');
    expect(rejection).toContain('url="/api/units"');
    assertContractShape(res.lines);
  });

  test("prints none for method and url when no incoming record holds the same reqId", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const unmatched =
      cleanLogsStdout() +
      pinoLine(30, "request rejected", {
        reqId: 99,
        err: { type: "Error", message: "Rate limit exceeded, retry in 59s", statusCode: 429 },
      }) +
      pinoLine(30, "request completed", {
        reqId: 99,
        res: { statusCode: 429 },
        responseTime: 4,
      });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: unmatched }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(0);
    for (const source of ["completion", "rejection"]) {
      const record = res.lines.find((l) => l.includes(`budget-record source="${source}"`));
      expect(record).toContain('reqId="99"');
      expect(record).toContain('method="none"');
      expect(record).toContain('url="none"');
    }
    assertContractShape(res.lines);
  });

  test("prints none for the method when the incoming request used a method outside the allowlist", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const exoticMethod =
      cleanLogsStdout() +
      pinoLine(
        30,
        "incoming request",
        { reqId: 20, req: { method: "PROPFIND", url: "/api/units" } },
        LOG_TS,
      ) +
      pinoLine(30, "request completed", {
        reqId: 20,
        res: { statusCode: 429 },
        responseTime: 5,
      });
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: exoticMethod }));

    const res = await finalize(["--mode", "default-budget"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(res.exitCode).toBe(0);
    const completion = res.lines.find((l) => l.includes('budget-record source="completion"'));
    expect(completion).toContain('method="none"');
    // the url still joins: only the unallowed method is withheld
    expect(completion).toContain('url="/api/units"');
    assertContractShape(res.lines);
  });
});

describe("docker stats memory parsing", () => {
  const STATS_ID = ID_A.slice(0, 12);
  const statsRow = (memKey, memValue, id = STATS_ID) =>
    `${JSON.stringify({ ID: id, CPUPerc: "0.5%", [memKey]: memValue })}\n`;

  test("converts the docker stats unit table to exact byte counts", () => {
    // hand-computed: 1.5KiB = 1536; 2.352MiB = floor(2466250.752 + 0.5);
    // 512MiB = 2^29; 1GiB = 2^30; 3TiB = 3 * 2^40
    expect(parseDockerSizeBytes("0B")).toBe(0);
    expect(parseDockerSizeBytes("1.5KiB")).toBe(1536);
    expect(parseDockerSizeBytes("2.352MiB")).toBe(2466251);
    expect(parseDockerSizeBytes("512MiB")).toBe(536870912);
    expect(parseDockerSizeBytes("1GiB")).toBe(1073741824);
    expect(parseDockerSizeBytes("3TiB")).toBe(3298534883328);
  });

  test("parses the documented MemUsage example into usage and limit bytes", () => {
    const parsed = parseStatsMemory(statsRow("MemUsage", "2.352MiB / 982.5MiB"), ID_A);
    expect(parsed).toEqual({ ok: true, code: null, usageBytes: 2466251, limitBytes: 1030225920 });
  });

  test("accepts the MemoryUsage field alias when MemUsage is absent", () => {
    const parsed = parseStatsMemory(statsRow("MemoryUsage", "512MiB / 512MiB"), ID_A);
    expect(parsed).toEqual({ ok: true, code: null, usageBytes: 536870912, limitBytes: 536870912 });
  });

  test("rejects garbage, extra spaces, decimal units and unknown suffixes as unparsable", () => {
    for (const value of [
      "banana",
      "2.352MiB/982.5MiB",
      "2.352MiB  /  982.5MiB",
      "2.352MiB / ",
      "2.352MB / 982.5MB",
      "2QiB / 1GiB",
      "2.352MiB / 982.5KB",
      "12345KiB / 1GiB",
    ]) {
      const parsed = parseStatsMemory(statsRow("MemUsage", value), ID_A);
      expect(parsed, value).toEqual({ ok: false, code: "unparsable" });
    }
  });

  test("rejects a missing memory field, a wrong row id and ambiguous rows", () => {
    expect(parseStatsMemory(`${JSON.stringify({ ID: STATS_ID })}\n`, ID_A)).toEqual({
      ok: false,
      code: "unparsable",
    });
    expect(parseStatsMemory(statsRow("MemUsage", "1MiB / 2MiB", "deadbeef1234"), ID_A)).toEqual({
      ok: false,
      code: "id-mismatch",
    });
    const twice = statsRow("MemUsage", "1MiB / 2MiB") + statsRow("MemUsage", "1MiB / 2MiB");
    expect(parseStatsMemory(twice, ID_A)).toEqual({ ok: false, code: "id-mismatch" });
  });

  test("rejects byte counts beyond the safe-integer range as unparsable", () => {
    // 1 YiB exceeds the safe-integer range: it must never print as 1.2e+28
    expect(parseDockerSizeBytes("1YiB")).toBe(null);
    expect(parseStatsMemory(statsRow("MemUsage", "1YiB / 1YiB"), ID_A)).toEqual({
      ok: false,
      code: "unparsable",
    });
  });

  test("rejects a row id shorter than twelve characters", () => {
    // docker prints 12-character short ids; a shorter prefix match is a
    // planted or broken row, never this container
    expect(parseStatsMemory(statsRow("MemUsage", "1MiB / 2MiB", ID_A.slice(0, 6)), ID_A)).toEqual({
      ok: false,
      code: "id-mismatch",
    });
  });
});

describe("memory phase", () => {
  const isStats = (args) =>
    args[0] === "docker" && args[1] === "stats" && args[2] === "--no-stream";
  const statsReply = reply(
    `${JSON.stringify({ ID: ID_A.slice(0, 12), MemUsage: "2.352MiB / 982.5MiB" })}\n`,
  );
  const memoryFile = (dir) => path.join(dir, "memory.ndjson");
  const readSpool = (dir) =>
    readFileSync(memoryFile(dir), "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

  test("appends one valid record and emits one sample line on a clean stats read", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(calls.some((c) => isStats(c.args) && c.args.at(-1) === ID_A)).toBe(true);
    expect(readSpool(dir)).toEqual([
      {
        utc: WORKLOAD_CUTOFF,
        at: "readiness",
        id: ID_A,
        usageBytes: 2466251,
        limitBytes: 1030225920,
        ok: true,
        code: null,
      },
    ]);
    expect(res.lines.at(-1)).toBe(
      `${PREFIX}memory-sample utc="${WORKLOAD_CUTOFF}" at="readiness" id="${ID_A}" usage="2466251" limit="1030225920" ok="true"`,
    );
    expect(statSync(memoryFile(dir)).mode & 0o777).toBe(0o600);
  });

  test("records a stats failure as ok=false and still exits zero", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: reply("", { code: 1 }) }]);

    const res = await runPhase("memory", ["--at", "drain"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(readSpool(dir)).toEqual([
      {
        utc: WORKLOAD_CUTOFF,
        at: "drain",
        id: ID_A,
        usageBytes: null,
        limitBytes: null,
        ok: false,
        code: "exit-1",
      },
    ]);
    expect(res.lines.at(-1)).toContain('ok="false"');
    expect(res.lines.at(-1)).toContain('code="exit-1"');
  });

  test("rejects an unknown --at value with a usage error before any command", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "bogus"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(2);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error at-invalid"))).toBe(true);
    expect(calls.length).toBe(0);
    expect(existsSync(memoryFile(dir))).toBe(false);
  });

  test("fails with record-missing when no observation record exists", async () => {
    const dir = tmpDir();
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(1);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "record-missing"))).toBe(true);
    expect(calls.length).toBe(0);
  });

  test("prints the fixed no-boot-id line and exits one when the record holds no boot id", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ boot: null }));
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(1);
    expect(res.lines.at(-1)).toBe(`${PREFIX}memory-sample ok="false" code="no-boot-id"`);
    expect(calls.length).toBe(0);
    expect(readSpool(dir)[0]).toMatchObject({
      at: "readiness",
      id: null,
      ok: false,
      code: "no-boot-id",
    });
  });

  test("stops appending at the spool cap and records the overflow marker", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(memoryFile(dir), `${" ".repeat(262143)}\n`);
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    // the cap stops the append and the marker is recorded; the unpersisted
    // sample fails the step even though the marker channel works
    expect(res.exitCode).toBe(1);
    expect(existsSync(path.join(dir, "memory.ndjson.overflow"))).toBe(true);
    expect(statSync(memoryFile(dir)).size).toBe(262144);
  });

  test("refuses a planted fifo at the spool path without hanging or following it", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    expect(spawnSync("mkfifo", [memoryFile(dir)]).status).toBe(0);
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    // the guarded open refuses the fifo: no hang, no throw, the sample still
    // prints, the fifo holds whatever the planter put there, and the failed
    // append drops the write-failed marker finalize reads; the unpersisted
    // sample fails the step
    expect(res.exitCode).toBe(1);
    expect(res.lines.at(-1)).toContain('ok="true"');
    expect(lstatSync(memoryFile(dir)).isFIFO()).toBe(true);
    expect(existsSync(path.join(dir, "memory.ndjson.write-failed"))).toBe(true);
  }, 2000);

  test("records a capped stats output as a failed sample, never a valid one", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const calls = [];
    const runner = routeRunner(calls, [
      {
        when: isStats,
        reply: reply(
          `${JSON.stringify({ ID: ID_A.slice(0, 12), MemUsage: "2.352MiB / 982.5MiB" })}\n`,
          { overflow: true },
        ),
      },
    ]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    const samples = readSpool(dir);
    expect(samples[0]).toMatchObject({ ok: false, code: "output-overflow" });
    expect(res.lines.at(-1)).toContain('ok="false"');
    expect(res.lines.at(-1)).toContain('code="output-overflow"');
  });

  test("drops the write-failed marker on a short spool write without flagging the record", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
      // every write lands fewer bytes than the line holds
      write: () => 1,
    });

    // the marker channel works so the record stays clean, and the
    // unpersisted sample still fails the step
    expect(res.exitCode).toBe(1);
    expect(existsSync(path.join(dir, "memory.ndjson.write-failed"))).toBe(true);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.memorySpoolProblem).toBeUndefined();
  });

  test("fails the memory phase when neither the spool nor the marker can be written", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    // the marker path holds a directory: the guarded marker create fails
    mkdirSync(path.join(dir, "memory.ndjson.write-failed"));
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
      write: () => 0,
    });

    // no evidence channel survived: the step fails instead of pretending
    expect(res.exitCode).toBe(1);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.memorySpoolProblem).toBe("write-failed");
  });

  test("fails the memory phase on the unpersisted sample itself even when the record write fails too", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    // the marker path holds a directory and the record write's temp path is
    // occupied: neither the marker nor the record rewrite can land, and the
    // phase's own exit is the last channel standing
    mkdirSync(path.join(dir, "memory.ndjson.write-failed"));
    mkdirSync(path.join(dir, `.observation.json.${process.pid}.tmp`));
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
      write: () => 0,
    });

    expect(res.exitCode).toBe(1);
  });

  test("never follows a planted symlink when creating the overflow marker", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    const victim = path.join(dir, "victim.txt");
    writeFileSync(victim, "keep-me");
    writeFileSync(memoryFile(dir), `${" ".repeat(262143)}\n`);
    symlinkSync(victim, path.join(dir, "memory.ndjson.overflow"));
    const calls = [];
    const runner = routeRunner(calls, [{ when: isStats, reply: statsReply }]);

    const res = await runPhase("memory", ["--at", "readiness"], {
      recordDir: dir,
      runner,
      sink: () => {},
      now: () => WORKLOAD_CUTOFF,
    });

    // the overflow marker cannot be created through the planted link, so
    // the failure lands on the record flag and the step fails instead of
    // pretending; the victim file survives byte-identical and the link is
    // never replaced
    expect(res.exitCode).toBe(1);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.memorySpoolProblem).toBe("write-failed");
    expect(readFileSync(victim, "utf8")).toBe("keep-me");
    expect(lstatSync(path.join(dir, "memory.ndjson.overflow")).isSymbolicLink()).toBe(true);
  });
});

describe("workload load-window memory sampling", () => {
  const isStats = (args) => args[0] === "docker" && args[1] === "stats";
  const STATS_ROW = `${JSON.stringify({ ID: ID_A.slice(0, 12), MemUsage: "1MiB / 512MiB" })}\n`;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const pump = async (v, ms) => {
    v.advance(ms);
    await flush();
  };
  // a manual virtual clock: timers fire in time order inside advance()
  function virtualTime() {
    const state = { nowMs: 0 };
    const timers = new Map();
    let seq = 0;
    return {
      nowMs: () => state.nowMs,
      clock: {
        setTimeout: (fn, ms) => {
          const handle = { id: seq++, fn, at: state.nowMs + ms };
          timers.set(handle.id, handle);
          return handle;
        },
        clearTimeout: (handle) => timers.delete(handle.id),
      },
      advance: (ms) => {
        const target = state.nowMs + ms;
        for (;;) {
          const due = [...timers.values()]
            .filter((t) => t.at <= target)
            .sort((a, b) => a.at - b.at)[0];
          if (!due) break;
          timers.delete(due.id);
          state.nowMs = Math.max(state.nowMs, due.at);
          due.fn();
        }
        state.nowMs = target;
      },
    };
  }
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const argv = (extra = []) => ["--name", "load", ...extra, "--", "node", "load-driver.mjs"];
  const statsCalls = (calls) => calls.filter((a) => isStats(a));

  function samplingRunner(calls, { child, holdFirstStats = null } = {}) {
    let statsSeen = 0;
    return async (args) => {
      calls.push([...args]);
      if (isStats(args)) {
        statsSeen++;
        if (statsSeen === 1 && holdFirstStats) return holdFirstStats.promise;
        return reply(STATS_ROW);
      }
      return child.promise;
    };
  }

  test("runs no stats command and identical window markers without the sampling flag", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const sinkLines = [];
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:42:00.000Z"];
    const runner = async (args) => {
      calls.push([...args]);
      return reply("");
    };

    const res = await runPhase("workload", argv(), {
      recordDir: dir,
      runner,
      sink: (l) => sinkLines.push(l),
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
    });

    expect(res.exitCode).toBe(0);
    expect(calls.length).toBe(1);
    expect(existsSync(path.join(dir, "memory.ndjson"))).toBe(false);
    expect(sinkLines[0]).toBe(`${PREFIX}window-start name="load" utc="2026-03-01T11:40:00.000Z"`);
    expect(sinkLines.at(-1)).toBe(
      `${PREFIX}window-end name="load" utc="2026-03-01T11:42:00.000Z" exit="0"`,
    );
    assertContractShape(res.lines);
  });

  test("samples on the cadence while the child runs and never starts one after it returns", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    const timers = [];
    const clock = {
      setTimeout: (fn) => {
        timers.push(fn);
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      sink: () => {},
    });
    let settled = false;
    phase.then(() => {
      settled = true;
    });
    await flush();
    timers.shift()(); // tick 0 fires at the window start
    await flush();
    // the first sample runs immediately; further samples wait for the cadence
    expect(statsCalls(calls).length).toBe(1);
    expect(settled).toBe(false);
    for (let i = 0; i < 2; i++) {
      timers.shift()();
      await flush();
      expect(statsCalls(calls).length).toBe(2 + i);
      expect(settled).toBe(false);
    }
    // the child returns while a cadence wait is pending
    child.resolve(reply("", { code: 5 }));
    const before = statsCalls(calls).length;
    const res = await phase;
    expect(statsCalls(calls).length).toBe(before);
    expect(res.exitCode).toBe(5);
    expect(
      res.lines.some((l) => l.includes('window-end name="load"') && l.includes('exit="5"')),
    ).toBe(true);
    const samples = readFileSync(path.join(dir, "memory.ndjson"), "utf8").trim().split("\n");
    expect(samples.length).toBe(3);
    for (const line of samples) expect(JSON.parse(line).at).toBe("during-load");
    assertContractShape(res.lines);
  });

  test("returns only after the in-flight sample finishes once the child is done", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    const heldStats = deferred();
    const order = [];
    const clock = {
      setTimeout: (fn) => {
        fn();
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child, holdFirstStats: heldStats });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      sink: () => {},
    });
    phase.then(() => order.push("phase-returned"));
    await flush();
    order.push("stats-in-flight");
    child.resolve(reply(""));
    await flush();
    await flush();
    // the wrapper must not settle while the sampler is still in flight
    expect(order).toEqual(["stats-in-flight"]);
    heldStats.resolve(reply(STATS_ROW));
    const res = await phase;
    expect(order).toEqual(["stats-in-flight", "phase-returned"]);
    assertContractShape(res.lines);
  });

  test("stops sampling entirely once the 180 second cap from the window start elapses", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    // virtual time: windowStart 0, first tick fires at 0, the cap check
    // sees 100000 (sampling proceeds), the sample-end read sees 200000 —
    // every later tick is past the cap
    const times = [0, 0, 0, 100000];
    const clock = {
      setTimeout: (fn) => {
        fn();
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      nowMs: () => times.shift() ?? 200000,
      sink: () => {},
    });
    await flush();
    child.resolve(reply(""));
    const res = await phase;

    // one sample ran inside the cap; every later tick is past it
    expect(statsCalls(calls).length).toBe(1);
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("ticks the sampler start-to-start from the window start around a two second stats command", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    const starts = [];
    const v = virtualTime();
    const runner = async (args) => {
      calls.push([...args]);
      if (isStats(args)) {
        starts.push(v.nowMs());
        v.advance(2000); // each stats command takes two seconds
        return reply(STATS_ROW);
      }
      return child.promise;
    };

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock: v.clock,
      nowMs: v.nowMs,
      sink: () => {},
    });
    await pump(v, 0); // tick 0 fires at the window start
    expect(starts).toEqual([0]);
    await pump(v, 3000); // reach the 5 s tick
    expect(starts).toEqual([0, 5000]);
    await pump(v, 3000); // reach the 10 s tick
    expect(starts).toEqual([0, 5000, 10000]);
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("skips the tick a six second stats command overlaps and resumes at the next start-to-start tick", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    const starts = [];
    const v = virtualTime();
    const runner = async (args) => {
      calls.push([...args]);
      if (isStats(args)) {
        starts.push(v.nowMs());
        v.advance(6000); // a stats command slower than the cadence
        return reply(STATS_ROW);
      }
      return child.promise;
    };

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock: v.clock,
      nowMs: v.nowMs,
      sink: () => {},
    });
    await pump(v, 0); // tick 0: sample runs 0 s .. 6 s
    expect(starts).toEqual([0]);
    // the 5 s tick came due inside the running sample: skipped, the next
    // sample starts at the 10 s tick
    await pump(v, 4000);
    expect(starts).toEqual([0, 10000]);
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("bounds the child with --deadline-ms through the runner option", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const runner = async (args, opts = {}) => {
      calls.push({ args: [...args], deadlineMs: opts.deadlineMs });
      if (isStats(args)) return reply(STATS_ROW);
      // a runner honoring the deadline: the hung child dies on the group
      // and reports the real runner's kill shape (code null, timedOut)
      return reply("", { code: null, signal: "SIGKILL", timedOut: true });
    };

    const res = await runPhase(
      "workload",
      argv(["--sample-every-ms", "5000", "--deadline-ms", "165000"]),
      { recordDir: dir, runner, sink: () => {}, nowMs: () => 0 },
    );

    const childCall = calls.find((c) => !isStats(c.args));
    expect(childCall.deadlineMs).toBe(165000);
    expect(res.exitCode).toBe(-1);
    expect(
      res.lines.some(
        (l) =>
          l.includes("window-end") &&
          l.includes('exit="-1"') &&
          l.includes('signal="SIGKILL"') &&
          l.includes('timeout="true"'),
      ),
    ).toBe(true);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows[0].exitCode).toBe(-1);
    expect(record.windows[0].signal).toBe("SIGKILL");
    expect(record.windows[0].timeout).toBe(true);
    assertContractShape(res.lines);
  });

  test("keeps the child deadline-free when the flag is absent", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const runner = async (args, opts = {}) => {
      calls.push({ args: [...args], deadlineMs: opts.deadlineMs });
      return reply("");
    };

    const res = await runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      sink: () => {},
      nowMs: () => 0,
    });

    expect(calls.find((c) => !isStats(c.args)).deadlineMs).toBe(null);
    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("prints the deadline usage error, drops the deadline and still runs the child", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const runner = async (args, opts = {}) => {
      calls.push({ args: [...args], deadlineMs: opts.deadlineMs });
      return reply("");
    };

    const res = await runPhase("workload", argv(["--deadline-ms", "99"]), {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error deadline-invalid"))).toBe(true);
    expect(calls.find((c) => !isStats(c.args)).deadlineMs).toBe(null);
    expect(calls.length).toBe(1);
    assertContractShape(res.lines);
  });

  test("prints window-end before the pending sample drains and reads endUtc before that line", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const sinkLines = [];
    const child = deferred();
    const heldStats = deferred();
    // now() reads in order: window start, pending sample utc, window end
    const times = [
      "2026-03-01T11:40:00.000Z",
      "2026-03-01T11:41:00.000Z",
      "2026-03-01T11:42:00.000Z",
    ];
    const clock = {
      setTimeout: (fn) => {
        fn();
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child, holdFirstStats: heldStats });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
      sink: (l) => sinkLines.push(l),
    });
    await flush();
    child.resolve(reply(""));
    // the wrapper must close the window before the sampler drains
    await flush();
    await flush();
    expect(sinkLines.some((l) => l.includes("window-end"))).toBe(true);
    expect(sinkLines.some((l) => l.startsWith(PREFIX + "memory-sample "))).toBe(false);
    heldStats.resolve(reply(STATS_ROW));
    const res = await phase;

    const endLine = sinkLines.find((l) => l.includes("window-end"));
    const sampleLine = sinkLines.find((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sinkLines.indexOf(endLine)).toBeLessThan(sinkLines.indexOf(sampleLine));
    expect(endLine).toContain('utc="2026-03-01T11:42:00.000Z"');
    expect(sampleLine).toContain('utc="2026-03-01T11:41:00.000Z"');
    expect(res.exitCode).toBe(0);
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.windows[0].endUtc).toBe("2026-03-01T11:42:00.000Z");
  });

  test("propagates a child-runner rejection after stopping the sampler without a window-end", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const sinkLines = [];
    const child = deferred();
    const timers = [];
    const clock = {
      setTimeout: (fn) => {
        timers.push(fn);
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      sink: (l) => sinkLines.push(l),
    });
    await flush();
    timers.shift()(); // tick 0 fires at the window start
    await flush();
    expect(statsCalls(calls).length).toBe(1);
    child.reject(new Error("runner exploded"));

    await expect(phase).rejects.toThrow("runner exploded");
    // a rejected child run never closes its window
    expect(sinkLines.some((l) => l.includes("window-end"))).toBe(false);
    // the sampler stopped with the child: pumping every pending cadence
    // timer, even far past the 180 s cap, starts no further stats call
    const before = statsCalls(calls).length;
    while (timers.length) timers.shift()();
    await flush();
    await flush();
    expect(statsCalls(calls).length).toBe(before);
  });

  test("clears the pending cadence timer when the child settles mid-cadence", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const child = deferred();
    const armed = new Set();
    const clock = {
      setTimeout: (fn) => {
        const handle = { fn };
        armed.add(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        armed.delete(handle);
      },
    };
    const runner = samplingRunner(calls, { child });

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      sink: () => {},
    });
    await flush();
    expect(armed.size).toBe(1);
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    // the sampler's cadence timer holds no armed handle after the child
    // settles: the workload process cannot linger one cadence past window-end
    expect(armed.size).toBe(0);
  });

  test("gives the tick due at 176 seconds only the two seconds of budget left after the reap reserve", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const deadlines = [];
    const child = deferred();
    const clockTime = { now: 0 };
    const timers = [];
    const clock = {
      setTimeout: (fn, ms) => {
        timers.push({ fn, at: clockTime.now + ms });
        return {};
      },
      clearTimeout: () => {},
    };
    const advanceTo = async (target) => {
      for (;;) {
        const index = timers.findIndex((t) => t.at <= target);
        if (index === -1) break;
        const [timer] = timers.splice(index, 1);
        clockTime.now = Math.max(clockTime.now, timer.at);
        timer.fn();
        await flush();
      }
      clockTime.now = target;
      await flush();
    };
    const runner = async (args, opts = {}) => {
      calls.push([...args]);
      if (isStats(args)) {
        deadlines.push(opts.deadlineMs);
        return reply(STATS_ROW);
      }
      return child.promise;
    };

    const phase = runPhase("workload", argv(["--sample-every-ms", "1000"]), {
      recordDir: dir,
      runner,
      clock,
      nowMs: () => clockTime.now,
      sink: () => {},
    });
    await advanceTo(176000); // ticks 0..176 fire; the last one runs with 2 s left
    expect(statsCalls(calls).length).toBe(177);
    expect(deadlines.at(-1)).toBe(2000);
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("skips the tick due at 178 seconds, whose budget the reap reserve exhausts", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const deadlines = [];
    const child = deferred();
    const clockTime = { now: 0 };
    const timers = [];
    const clock = {
      setTimeout: (fn, ms) => {
        timers.push({ fn, at: clockTime.now + ms });
        return {};
      },
      clearTimeout: () => {},
    };
    const advanceTo = async (target) => {
      for (;;) {
        const index = timers.findIndex((t) => t.at <= target);
        if (index === -1) break;
        const [timer] = timers.splice(index, 1);
        clockTime.now = Math.max(clockTime.now, timer.at);
        timer.fn();
        await flush();
      }
      clockTime.now = target;
      await flush();
    };
    const runner = async (args, opts = {}) => {
      calls.push([...args]);
      if (isStats(args)) {
        deadlines.push(opts.deadlineMs);
        return reply(STATS_ROW);
      }
      return child.promise;
    };

    const phase = runPhase("workload", argv(["--sample-every-ms", "1000"]), {
      recordDir: dir,
      runner,
      clock,
      nowMs: () => clockTime.now,
      sink: () => {},
    });
    await advanceTo(177000); // ticks 0..177 fire; the last runs with 1 s left
    expect(statsCalls(calls).length).toBe(178);
    expect(deadlines.at(-1)).toBe(1000);
    await advanceTo(178000); // the 178 s tick has no usable budget: skipped
    expect(statsCalls(calls).length).toBe(178);
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    assertContractShape(res.lines);
  });

  test("keeps the sampler's persistence flag on the record through the window-end write", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    // the spool write lands short and the marker cannot be created either:
    // the sampler's only channel is the wrapper's own record write
    mkdirSync(path.join(dir, "memory.ndjson.write-failed"));
    const calls = [];
    const sinkLines = [];
    const child = deferred();
    const timers = [];
    const clock = {
      setTimeout: (fn) => {
        timers.push(fn);
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:42:00.000Z"];

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
      sink: (l) => sinkLines.push(l),
      // every spool write lands short: the sampler's append fails
      write: () => 0,
    });
    await flush();
    timers.shift()(); // tick 0 fires at the window start
    await flush();
    child.resolve(reply(""));
    const res = await phase;

    expect(res.exitCode).toBe(0);
    expect(sinkLines.some((l) => l.includes("window-end"))).toBe(true);
    // the flag the sampler raised survives the wrapper's own record write
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.memorySpoolProblem).toBe("write-failed");

    // sustained finalize over that record rejects on the persisted flag
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    writeFileSync(resultFile(dir), validLoadResult());
    const finalizeRoutes = [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      { when: (args) => isInspect(args, ID_A), reply: reply(inspectJson(ID_A)) },
      {
        when: isLogs,
        reply: reply(
          pinoLine(
            30,
            "incoming request",
            { reqId: 10, req: { method: "GET", url: "/units" } },
            "2026-03-01T11:41:00.000Z",
          ),
        ),
      },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ];
    const fin = await finalize([], {
      recordDir: dir,
      runner: routeRunner([], finalizeRoutes),
      capture: captureFake([]),
      env: { COMPOSE_E2E_MODE: "sustained-load" },
    });
    const loadLine = fin.lines.find((l) => l.startsWith(PREFIX + "load-verdict "));
    expect(loadLine).toContain("REJECTED");
    expect(loadLine).toContain('reason="spool-write-failed"');
    expect(fin.exitCode).toBe(1);
    assertContractShape(fin.lines);
  });

  test("fails the wrapper when the sampler flag cannot be persisted on a clean child exit", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    // the spool write lands short, the marker path is occupied, and the
    // record write's temp path is occupied too: no evidence channel lands
    mkdirSync(path.join(dir, "memory.ndjson.write-failed"));
    mkdirSync(path.join(dir, `.observation.json.${process.pid}.tmp`));
    const calls = [];
    const child = deferred();
    const timers = [];
    const clock = {
      setTimeout: (fn) => {
        timers.push(fn);
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:42:00.000Z"];

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
      sink: () => {},
      write: () => 0,
    });
    await flush();
    timers.shift()(); // tick 0 fires at the window start
    await flush();
    child.resolve(reply(""));
    const res = await phase;

    // a clean child exit must never report success when even the flag
    // write failed
    expect(res.exitCode).toBe(1);
    expect(
      res.lines.some((l) => l.startsWith(`${PREFIX}record-write-failed code="write-failed"`)),
    ).toBe(true);
    assertContractShape(res.lines);
  });

  test("never masks a nonzero child exit with the flag-write failure", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    mkdirSync(path.join(dir, "memory.ndjson.write-failed"));
    mkdirSync(path.join(dir, `.observation.json.${process.pid}.tmp`));
    const calls = [];
    const child = deferred();
    const timers = [];
    const clock = {
      setTimeout: (fn) => {
        timers.push(fn);
        return {};
      },
      clearTimeout: () => {},
    };
    const runner = samplingRunner(calls, { child });
    const times = ["2026-03-01T11:40:00.000Z", "2026-03-01T11:42:00.000Z"];

    const phase = runPhase("workload", argv(["--sample-every-ms", "5000"]), {
      recordDir: dir,
      runner,
      clock,
      now: () => times.shift() ?? WORKLOAD_CUTOFF,
      sink: () => {},
      write: () => 0,
    });
    await flush();
    timers.shift()(); // tick 0 fires at the window start
    await flush();
    child.resolve(reply("", { code: 3 }));
    const res = await phase;

    // the child's own nonzero exit is the verdict; the flag-write failure
    // never masks it
    expect(res.exitCode).toBe(3);
    assertContractShape(res.lines);
  });

  test("prints the usage error and still runs the child for an out-of-band cadence value", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord({ windows: [] }));
    const calls = [];
    const runner = async (args) => {
      calls.push([...args]);
      return reply("");
    };

    const res = await runPhase("workload", argv(["--sample-every-ms", "99"]), {
      recordDir: dir,
      runner,
      sink: () => {},
    });

    expect(res.exitCode).toBe(0);
    expect(res.lines.some((l) => l.startsWith(PREFIX + "usage-error sample-every-invalid"))).toBe(
      true,
    );
    expect(calls.length).toBe(1);
    expect(existsSync(path.join(dir, "memory.ndjson"))).toBe(false);
    assertContractShape(res.lines);
  });
});

describe("finalize sustained-load mode", () => {
  const SUSTAINED_TS = "2026-03-01T11:41:00.000Z";
  const MIB = (n) => n * 1024 * 1024;
  const memoryFile = (dir) => path.join(dir, "memory.ndjson");

  function sustainedRecord(overrides = {}) {
    return baseRecord({
      windows: [
        {
          name: "load",
          startUtc: "2026-03-01T11:40:00.000Z",
          endUtc: "2026-03-01T11:42:00.000Z",
          exitCode: 0,
        },
      ],
      ...overrides,
    });
  }

  function sustainedLogsStdout() {
    return pinoLine(
      30,
      "incoming request",
      { reqId: 10, req: { method: "GET", url: "/units" } },
      SUSTAINED_TS,
    );
  }

  function memorySampleLine(at, usageBytes, utc, overrides = {}) {
    return (
      JSON.stringify({
        utc,
        at,
        id: ID_A,
        usageBytes,
        limitBytes: MIB(512),
        ok: true,
        code: null,
        ...overrides,
      }) + "\n"
    );
  }

  function completeMemorySpool() {
    return (
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z")
    );
  }

  function loadVerdictLine(lines) {
    return lines.find((l) => l.startsWith(PREFIX + "load-verdict "));
  }
  function loadVerdictValue(lines) {
    return loadVerdictLine(lines)?.split(" ")[2] ?? null;
  }
  function loadReasonValue(lines) {
    const m = loadVerdictLine(lines)?.match(/reason="([A-Za-z0-9_-]+)"/);
    return m ? m[1] : null;
  }

  async function sustainedFinalize({
    record = sustainedRecord(),
    spool = completeMemorySpool(),
    argv = ["--mode", "sustained-load"],
    runnerRoutes = null,
    result = validLoadResult(),
  } = {}) {
    const dir = tmpDir();
    writeRecordFile(dir, record);
    if (spool !== null) writeFileSync(memoryFile(dir), spool);
    if (result !== null) writeFileSync(resultFile(dir), result);
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(
      log,
      runnerRoutes ?? cleanRoutes({ logsStdout: sustainedLogsStdout() }),
    );
    const res = await finalize(argv, { recordDir: dir, runner, capture: captureFake([]) });
    return { ...res, dir, log };
  }

  test("passes the load verdict and exits zero on a clean probe fixture", async () => {
    const res = await sustainedFinalize({});

    expect(res.exitCode).toBe(0);
    expect(loadVerdictValue(res.lines)).toBe("PASS");
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    const coverage = res.lines.find((l) => l.startsWith(PREFIX + "budget-coverage "));
    expect(coverage).toContain('expected="load"');
    expect(res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample ")).length).toBe(3);
    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="true"');
    expect(evidence).toContain('missing=""');
    const record = JSON.parse(readFileSync(path.join(res.dir, "observation.json"), "utf8"));
    expect(record.loadVerdict).toBe("PASS");
    expect(record.budgetVerdict).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("normalizes the sustained mode casing like the GitHub expression comparison", async () => {
    const res = await sustainedFinalize({ argv: ["--mode", "Sustained-Load"] });

    expect(res.exitCode).toBe(0);
    expect(loadVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the readiness sample is missing", async () => {
    const spool =
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z");
    const res = await sustainedFinalize({ spool });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("memory-readiness-missing");
    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('missing="readiness"');
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the during-load sample is missing", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z");
    const res = await sustainedFinalize({ spool });

    expect(res.exitCode).toBe(1);
    expect(loadReasonValue(res.lines)).toBe("memory-during-load-missing");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the drain sample is missing", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z");
    const res = await sustainedFinalize({ spool });

    expect(res.exitCode).toBe(1);
    expect(loadReasonValue(res.lines)).toBe("memory-drain-missing");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict on a nonzero load window exit while the budget still passes", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        windows: [
          {
            name: "load",
            startUtc: "2026-03-01T11:40:00.000Z",
            endUtc: "2026-03-01T11:42:00.000Z",
            exitCode: 7,
          },
        ],
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("load-exit-nonzero");
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("records a wrapper deadline kill as a timeout window the load verdict rejects as nonzero", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        windows: [
          {
            name: "load",
            startUtc: "2026-03-01T11:40:00.000Z",
            endUtc: "2026-03-01T11:42:00.000Z",
            exitCode: -1,
            signal: "SIGKILL",
            timeout: true,
          },
        ],
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("load-exit-nonzero");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the load window exit is unconfirmed", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        windows: [
          {
            name: "load",
            startUtc: "2026-03-01T11:40:00.000Z",
            endUtc: "2026-03-01T11:42:00.000Z",
            exitCode: null,
          },
        ],
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("PASS");
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("load-exit-unconfirmed");
    assertContractShape(res.lines);
  });

  test("treats an externally killed load window as unconfirmed even without a wrapper timeout", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        windows: [
          {
            name: "load",
            startUtc: "2026-03-01T11:40:00.000Z",
            endUtc: "2026-03-01T11:42:00.000Z",
            exitCode: -1,
            signal: "SIGKILL",
          },
        ],
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("load-exit-unconfirmed");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict for an unexplained load window gap", async () => {
    const res = await sustainedFinalize({ record: sustainedRecord({ windows: [] }) });

    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("window-gap");
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("window-load-gap");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict for an interrupted load window", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        windows: [{ name: "load", startUtc: SUSTAINED_TS, endUtc: null, exitCode: null }],
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(budgetReasonValue(res.lines)).toBe("window-interrupted");
    expect(loadReasonValue(res.lines)).toBe("window-load-interrupted");
    assertContractShape(res.lines);
  });

  test("rejects the budget on zero traffic inside the load window", async () => {
    const res = await sustainedFinalize({
      runnerRoutes: cleanRoutes({ logsStdout: cleanLogsStdout() }),
    });

    // cleanLogsStdout carries traffic only inside the bdd/spec windows; the
    // load window holds none
    expect(res.exitCode).toBe(1);
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("no-traffic");
    assertContractShape(res.lines);
  });

  test("complete is false whenever a spool problem exists and the verdict names it", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, sustainedRecord());
    writeFileSync(memoryFile(dir), completeMemorySpool());
    writeFileSync(path.join(dir, "memory.ndjson.overflow"), "");
    writeFileSync(resultFile(dir), validLoadResult());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: sustainedLogsStdout() }));

    const res = await finalize(["--mode", "sustained-load"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    // complete is false whenever a spool problem exists, and the load
    // verdict names that problem as its reason
    expect(evidence).toContain('complete="false"');
    expect(evidence).toContain('reason="spool-overflow"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-overflow");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("fails closed when the memory spool path holds a directory", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, sustainedRecord());
    mkdirSync(memoryFile(dir));
    writeFileSync(resultFile(dir), validLoadResult());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: sustainedLogsStdout() }));

    const res = await finalize(["--mode", "sustained-load"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="false"');
    expect(evidence).toContain('reason="spool-unreadable"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-unreadable");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("picks spool-unreadable over spool-overflow when both spool problems exist", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, sustainedRecord());
    mkdirSync(memoryFile(dir));
    writeFileSync(path.join(dir, "memory.ndjson.overflow"), "");
    writeFileSync(resultFile(dir), validLoadResult());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: sustainedLogsStdout() }));

    const res = await finalize(["--mode", "sustained-load"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-unreadable");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict on corrupt spool evidence but not on a failed measurement", async () => {
    const measured =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      // a failed measurement with a real code: not corrupt, but the
      // during-load phase then lacks a valid sample
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z", {
        ok: false,
        code: "exit-1",
        usageBytes: null,
      }) +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z");
    const measuredRes = await sustainedFinalize({ spool: measured });
    expect(loadReasonValue(measuredRes.lines)).toBe("memory-during-load-missing");

    // the same phases with one corrupt line instead: the corrupt-evidence
    // reason outranks the missing phase
    const corrupt =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z", {
        usageBytes: "not-a-number",
      });
    const res = await sustainedFinalize({ spool: corrupt });
    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="false"');
    expect(evidence).toContain('reason="spool-invalid"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-invalid");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the write-failed marker exists", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, sustainedRecord());
    writeFileSync(memoryFile(dir), completeMemorySpool());
    writeFileSync(path.join(dir, "memory.ndjson.write-failed"), "");
    writeFileSync(resultFile(dir), validLoadResult());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: sustainedLogsStdout() }));

    const res = await finalize(["--mode", "sustained-load"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="false"');
    expect(evidence).toContain('reason="spool-write-failed"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-write-failed");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("treats a sample naming another container as corrupt evidence", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z", { id: ID_B });
    const res = await sustainedFinalize({ spool });

    const sampleLines = res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sampleLines.at(-1)).toContain('ok="false"');
    expect(sampleLines.at(-1)).toContain('code="invalid"');
    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="false"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-invalid");
    assertContractShape(res.lines);
  });

  test("marks an ok spool record without usage bytes as invalid", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z", { usageBytes: null });
    const res = await sustainedFinalize({ spool });

    const sampleLines = res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sampleLines.at(-1)).toContain('ok="false"');
    expect(sampleLines.at(-1)).toContain('code="invalid"');
    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain('valid="2"');
    expect(summary).toContain('failed="1"');
    assertContractShape(res.lines);
  });

  test("prints utc=none for an unparsable spool line", async () => {
    const res = await sustainedFinalize({ spool: completeMemorySpool() + "garbage-line\n" });

    const sampleLines = res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sampleLines.at(-1)).toContain('utc="none"');
    expect(sampleLines.at(-1)).not.toContain('utc="null"');
    assertContractShape(res.lines);
  });

  test("caps the printed memory-sample lines at 200 and counts the omitted remainder", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z") +
      Array.from({ length: 201 }, (_, i) =>
        memorySampleLine(
          "during-load",
          MIB(100 + i),
          `2026-03-01T11:41:00.${String(i + 1).padStart(3, "0")}Z`,
        ),
      ).join("");
    const res = await sustainedFinalize({ spool });

    const sampleLines = res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sampleLines.length).toBe(200);
    const omitted = res.lines.find((l) => l.startsWith(PREFIX + "memory-sample-omitted "));
    expect(omitted).toContain('count="3"');
    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain('samples="203"');
    expect(summary).toContain('duringLoadSamples="201"');
    assertContractShape(res.lines);
  });

  test("reports negative headroom when peak usage exceeds the limit", async () => {
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(640), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("drain", MIB(640), "2026-03-01T11:45:00.000Z");
    const res = await sustainedFinalize({ spool });

    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain(`peakBytes="${MIB(640)}"`);
    expect(summary).toContain(`headroomBytes="${MIB(512) - MIB(640)}"`);
    expect(summary).toContain('headroomPct="-25.0"');
    assertContractShape(res.lines);
  });

  test("keeps the load verdict in the documented order and fails on restart evidence", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        boot: { ...sustainedRecord().boot, restartCount: 1 },
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("stability-UNSTABLE");
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    const indexOf = (marker) => res.lines.findIndex((l) => l.startsWith(PREFIX + marker));
    expect(indexOf("budget-verdict")).toBeLessThan(indexOf("load-verdict"));
    expect(indexOf("load-verdict")).toBeLessThan(indexOf("restart-evidence"));
    expect(indexOf("restart-evidence")).toBeLessThan(indexOf("verdict"));
    assertContractShape(res.lines);
  });

  test("fails on an oom-killed boot with the load verdict naming the stability gate", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({
        boot: { ...sustainedRecord().boot, oomKilled: true },
      }),
    });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("UNSTABLE");
    expect(res.lines.some((l) => l.includes('restart-evidence kind="oom-killed"'))).toBe(true);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("stability-UNSTABLE");
    assertContractShape(res.lines);
  });

  test("flags an unhealthy final state and still fails the job in sustained mode", async () => {
    const routes = [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      {
        when: (args) => isInspect(args, ID_A),
        reply: reply(
          inspectJson(ID_A, { State: { Health: { Status: "unhealthy", FailingStreak: 2 } } }),
        ),
      },
      { when: isLogs, reply: reply(sustainedLogsStdout()) },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ];
    const res = await sustainedFinalize({ runnerRoutes: routes });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(res.lines.some((l) => l.startsWith(PREFIX + "abnormal-final-state true"))).toBe(true);
    expect(loadVerdictValue(res.lines)).toBe("PASS");
    assertContractShape(res.lines);
  });

  test("rejects the budget on a 429 pair inside the load window and exits nonzero", async () => {
    const throttled =
      sustainedLogsStdout() +
      pinoLine(
        30,
        "incoming request",
        { reqId: 20, req: { method: "GET", url: "/units" } },
        SUSTAINED_TS,
      ) +
      pinoLine(
        30,
        "request rejected",
        {
          reqId: 20,
          err: { type: "Error", message: "Rate limit exceeded, retry in 59s", statusCode: 429 },
        },
        SUSTAINED_TS,
      ) +
      pinoLine(
        30,
        "request completed",
        { reqId: 20, res: { statusCode: 429 }, responseTime: 2 },
        SUSTAINED_TS,
      );
    const res = await sustainedFinalize({ runnerRoutes: cleanRoutes({ logsStdout: throttled }) });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("PASS");
    expect(budgetVerdictValue(res.lines)).toBe("REJECTED");
    expect(budgetReasonValue(res.lines)).toBe("server-429-completions");
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("budget-REJECTED");
    const indexOf = (marker) => res.lines.findIndex((l) => l.startsWith(PREFIX + marker));
    expect(indexOf("budget-verdict")).toBeLessThan(indexOf("load-verdict"));
    expect(indexOf("load-verdict")).toBeLessThan(indexOf("verdict"));
    assertContractShape(res.lines);
  });

  test("rejects the load verdict for a not-attempted boot even with complete memory and result evidence", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({ bootAttempted: false, boot: null, capturePid: undefined }),
      runnerRoutes: cleanRoutes({ psStdout: "", logsStdout: sustainedLogsStdout() }),
    });

    expect(res.exitCode).toBe(1);
    expect(verdictValue(res.lines)).toBe("NOT_ATTEMPTED");
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("stability-NOT_ATTEMPTED");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver's result file is missing", async () => {
    const res = await sustainedFinalize({ result: null });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-missing");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver's result file is unparsable", async () => {
    const res = await sustainedFinalize({ result: "not-json-at-all\n" });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-unreadable");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver's result file carries an unexpected key", async () => {
    const extra = JSON.parse(validLoadResult());
    extra.extraKey = 1;
    const res = await sustainedFinalize({ result: `${JSON.stringify(extra)}\n` });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-invalid");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver's result file reports incomplete delivery", async () => {
    const short = JSON.parse(validLoadResult());
    short.completed = 1199;
    const res = await sustainedFinalize({ result: `${JSON.stringify(short)}\n` });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-incomplete");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver started before the load window", async () => {
    const stale = JSON.parse(validLoadResult());
    stale.startedUtc = "2026-03-01T11:39:00.000Z";
    const res = await sustainedFinalize({ result: `${JSON.stringify(stale)}\n` });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-stale");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the driver's result file lacks its start time", async () => {
    const missing = JSON.parse(validLoadResult());
    delete missing.startedUtc;
    const res = await sustainedFinalize({ result: `${JSON.stringify(missing)}\n` });

    expect(res.exitCode).toBe(1);
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("result-invalid");
    assertContractShape(res.lines);
  });

  test("rejects the load verdict when the record carries an unresolved spool-write flag", async () => {
    const res = await sustainedFinalize({
      record: sustainedRecord({ memorySpoolProblem: "write-failed" }),
    });

    const evidence = res.lines.find((l) => l.startsWith(PREFIX + "memory-evidence "));
    expect(evidence).toContain('complete="false"');
    expect(evidence).toContain('reason="spool-write-failed"');
    expect(loadVerdictValue(res.lines)).toBe("REJECTED");
    expect(loadReasonValue(res.lines)).toBe("spool-write-failed");
    expect(res.exitCode).toBe(1);
    assertContractShape(res.lines);
  });

  test("never prints a hostile spool line unescaped and counts it as failed", async () => {
    const hostile =
      JSON.stringify({
        utc: "2026-03-01T11:41:00.000Z",
        at: "during-load",
        id: ID_A,
        usageBytes: "99999999999999999999999",
        limitBytes: null,
        ok: true,
        code: "::error::evil",
      }) + "\n";
    const res = await sustainedFinalize({ spool: completeMemorySpool() + hostile });

    assertContractShape(res.lines);
    const joined = res.lines.join("\n");
    expect(joined).not.toContain("::error::evil");
    const sampleLines = res.lines.filter((l) => l.startsWith(PREFIX + "memory-sample "));
    expect(sampleLines.length).toBe(4);
    expect(sampleLines.at(-1)).toContain('ok="false"');
    expect(sampleLines.at(-1)).toContain('code="invalid"');
    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain('samples="4"');
    expect(summary).toContain('valid="3"');
    expect(summary).toContain('failed="1"');
    assertContractShape(res.lines);
  });

  test("summarizes a fixed sample series with hand-computed baseline, peak, headroom, halves and trend", async () => {
    // linear rise 100 MiB -> 120 MiB across five during-load samples 30 s
    // apart: peak 120 MiB, halves 107492864 / 120586240, trend +10 MiB/min
    const spool =
      memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z") +
      memorySampleLine("during-load", MIB(100), "2026-03-01T11:41:00.000Z") +
      memorySampleLine("during-load", MIB(105), "2026-03-01T11:41:30.000Z") +
      memorySampleLine("during-load", MIB(110), "2026-03-01T11:42:00.000Z") +
      memorySampleLine("during-load", MIB(115), "2026-03-01T11:42:30.000Z") +
      memorySampleLine("during-load", MIB(120), "2026-03-01T11:43:00.000Z") +
      memorySampleLine("drain", MIB(120), "2026-03-01T11:45:00.000Z");
    const res = await sustainedFinalize({ spool });

    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain(`baselineBytes="${MIB(100)}"`);
    expect(summary).toContain(`peakBytes="${MIB(120)}"`);
    expect(summary).toContain(`endBytes="${MIB(120)}"`);
    expect(summary).toContain(`limitBytes="${MIB(512)}"`);
    expect(summary).toContain('limitSource="stats"');
    expect(summary).toContain(`headroomBytes="${MIB(512) - MIB(120)}"`);
    expect(summary).toContain('headroomPct="76.6"');
    expect(summary).toContain('duringLoadSamples="5"');
    expect(summary).toContain(`firstHalfMeanBytes="${Math.round((MIB(100) + MIB(105)) / 2)}"`);
    expect(summary).toContain(
      `secondHalfMeanBytes="${Math.round((MIB(110) + MIB(115) + MIB(120)) / 3)}"`,
    );
    expect(summary).toContain('trendBytesPerMin="10485760.000"');
    assertContractShape(res.lines);
  });

  test("reads the limit from the final inspect when it carries a positive byte value", async () => {
    const spool = memorySampleLine("readiness", MIB(100), "2026-03-01T11:39:00.000Z");
    const routes = [
      { when: isPs, reply: reply(`${JSON.stringify(psRow(ID_A))}\n`) },
      {
        when: (args) => isInspect(args, ID_A),
        reply: reply(inspectJson(ID_A, { HostConfig: { Memory: 536870912 } })),
      },
      { when: isLogs, reply: reply(sustainedLogsStdout()) },
      { when: isReplay, reply: reply("") },
      { when: isDown, reply: reply("") },
    ];
    const res = await sustainedFinalize({ spool, runnerRoutes: routes });

    const summary = res.lines.find((l) => l.startsWith(PREFIX + "memory-summary "));
    expect(summary).toContain('limitSource="inspect"');
    expect(summary).toContain('limitBytes="536870912"');
    assertContractShape(res.lines);
  });

  test("emits none of the memory or load lines outside the sustained mode", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(memoryFile(dir), completeMemorySpool());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: cleanLogsStdout() }));

    const res = await finalize(["--mode", "matrix"], {
      recordDir: dir,
      runner,
      capture: captureFake([]),
    });

    for (const marker of ["memory-sample", "memory-summary", "memory-evidence", "load-verdict"]) {
      expect(
        res.lines.some((l) => l.startsWith(PREFIX + marker)),
        `no ${marker} line in matrix mode`,
      ).toBe(false);
    }
    const record = JSON.parse(readFileSync(path.join(dir, "observation.json"), "utf8"));
    expect(record.loadVerdict).toBeUndefined();
    assertContractShape(res.lines);
  });
});
