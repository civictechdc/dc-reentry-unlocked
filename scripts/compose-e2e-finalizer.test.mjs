import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  runPhase,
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
const FINALIZER_SCRIPT = fileURLToPath(new URL("./compose-e2e-finalizer.mjs", import.meta.url));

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

function pinoLine(level, msg, extras = {}) {
  return `${LOG_TS} ${JSON.stringify({ level, msg, time: 1772000000000, ...extras })}\n`;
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
  // the nested req/res shape is what Fastify's built-in logger emits
  return (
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

  test("caps parsed log lines and flags the line truncation without printing the dropped tail", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeStatusFile(dir, "stopped");
    const lateMarker = "late-line-beyond-cap-7f3k";
    const manyLines =
      `${LOG_TS} ${JSON.stringify({ level: 30, msg: "tick" })}\n`.repeat(200005) +
      `${LOG_TS} ${JSON.stringify({ level: 30, msg: lateMarker })}\n`;
    const log = [];
    const runner = routeRunner(log, cleanRoutes({ logsStdout: manyLines }));

    const res = await finalize([], { recordDir: dir, runner, capture: captureFake([]) });

    expect(
      res.lines.some((l) => l.startsWith(PREFIX + 'log-lines-truncated truncated="true"')),
    ).toBe(true);
    const logsLine = res.lines.find((l) => l.startsWith(PREFIX + "logs service="));
    expect(logsLine).toContain('lines="200000"');
    expect(res.lines.every((l) => !l.includes(lateMarker))).toBe(true);
    assertContractShape(res.lines);
  }, 20000);

  test("parses a pretty json array from compose ps like the json-lines shape", async () => {
    const dir = tmpDir();
    writeRecordFile(dir, baseRecord());
    writeFileSync(path.join(dir, "events.ndjson"), stableSpoolEvents());
    writeStatusFile(dir, "stopped");
    const log = [];
    const runner = routeRunner(
      log,
      cleanRoutes({ psStdout: JSON.stringify([psRow(ID_A)], null, 2) }),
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
    const bidiValue = "line\u2028separator\u2029mark\u200e\u202cbidi\u007f\u0085\u061cdel";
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
        req: { method: "GET", url: `//evil.example.com/api/units?x=${secret}` },
        res: { statusCode: 200 },
        responseTime: 3,
      }) +
      `raw\u000bnonjson ${nonjsonMarker}\n`;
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
  });
});

describe("record dir hygiene", () => {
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
