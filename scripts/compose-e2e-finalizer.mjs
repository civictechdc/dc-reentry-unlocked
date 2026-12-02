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
 * - finalize:  meant for an `if: always()` step. Streams collected evidence
 *              (final compose ps, per-container inspect facts, lifecycle
 *              events, API request logs) to stdout line by line as it is
 *              produced, computes the fail-closed stability verdict
 *              (PASS / UNSTABLE / INCONCLUSIVE / NOT_ATTEMPTED), and tears
 *              the Compose stack down last in a finally block, reporting
 *              cleanup separately from the verdict.
 *
 * Modes for finalize: "matrix" (default) runs the real finalize path;
 * "finalizer-self-test" runs a built-in fixture with fixed restart evidence
 * and never touches Docker. Unknown modes are rejected without echoing the
 * value.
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
const LOG_LINE_CAP = 200000;
const EVENTS_FILE_CAP_BYTES = 8 * 1024 * 1024;
const RECORD_FILE_CAP_BYTES = 1024 * 1024;
const JOB_KEY_PATTERN = /^[A-Za-z0-9-]{0,64}$/;
const REQ_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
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
const PHASES = ["setup", "up", "checkpoint", "finalize", "capture"];
const COMMON_FLAGS = { "--project": true, "--service": true, "--record": true };
const PHASE_FLAGS = {
  setup: COMMON_FLAGS,
  up: COMMON_FLAGS,
  checkpoint: COMMON_FLAGS,
  finalize: { ...COMMON_FLAGS, "--mode": true },
  capture: { ...COMMON_FLAGS, "--until": true },
};

// ---------------------------------------------------------------------------
// output contract
// ---------------------------------------------------------------------------

const UNICODE_FORGEABLE =
  /[\u007f\u0080-\u009f\u061c\u2028\u2029\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u{feff}]/gu;

/**
 * JSON-quotes a value so spaces inside it cannot forge extra tokens on the
 * line, and escapes bidirectional/invisible/control Unicode characters JSON
 * leaves bare (U+007F, U+0080..U+009F, U+061C, U+2028, U+2029, U+200E,
 * U+200F, U+202A..U+202E, U+2066..U+2069, U+FEFF).
 */
function q(value) {
  return JSON.stringify(String(value)).replace(
    UNICODE_FORGEABLE,
    (ch) => `\\u${ch.codePointAt(0).toString(16).padStart(4, "0")}`,
  );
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
 * { code, stdout, stderr, timedOut, overflow } and never throws.
 * `deadlineMs: null` runs without a deadline (the CI job timeout bounds it
 * instead) and stays in the caller's process group — `compose up` inherits
 * stdio there, so a detached group would detach it from the job's signal
 * handling for no benefit.
 */
export function defaultRunner(args, opts = {}) {
  const deadlineMs =
    opts.deadlineMs === null ? null : Number.isInteger(opts.deadlineMs) ? opts.deadlineMs : 15000;
  const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : 1024 * 1024;
  const inheritStdio = opts.inheritStdio === true;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(args[0], args.slice(1), {
        shell: false,
        detached: deadlineMs !== null,
        stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        code: -1,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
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
      resolve(value);
    };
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
    child.on("close", (code) => {
      if (timer !== null) defaultClock.clearTimeout(timer);
      if (fallbackTimer !== null) defaultClock.clearTimeout(fallbackTimer);
      settle({
        code: typeof code === "number" ? code : -1,
        stdout,
        stderr,
        timedOut,
        overflow,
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
 * can swap the path between this check and a read of the same open. Callers
 * must not read an irregular file.
 */
function recordFileKind(recordDir, name) {
  return openRecordDirFile(path.join(recordDir, name)).state;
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
  let flags;
  try {
    flags = parseFlags(Array.isArray(argv) ? argv : [], PHASE_FLAGS[phase]);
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
    runner: deps.runner ?? defaultRunner,
    clock: deps.clock ?? defaultClock,
    now: deps.now ?? defaultNow,
    capture: deps.capture ?? defaultCapture,
  };
  if (phase === "setup") return runSetup(ctx);
  if (phase === "up") return runUp(ctx);
  if (phase === "checkpoint") return runCheckpoint(ctx);
  if (phase === "capture") return runCapture(ctx);
  return runFinalize(ctx);
}

async function runSetup(ctx) {
  const { out, flags, env, recordDir, now, capture } = ctx;
  const service = safeName(flags["--service"]) ?? DEFAULT_SERVICE;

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

  if (!project) {
    out.emit("capture", `status=${q("failed")}`, `reason=${q("project-unresolved")}`);
    return { exitCode: 0, lines: out.lines };
  }

  // clear stale capture side files from any earlier attempt in this dir
  for (const name of [CAPTURE_STOP_FILE, CAPTURE_STATUS_FILE, EVENTS_OVERFLOW_FILE]) {
    try {
      rmSync(path.join(recordDir, name));
    } catch {}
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
 * Splits the log text into lines without materializing a full split of a
 * possibly 32 MiB string: at most `cap` lines are collected, scanning with
 * indexOf offsets, and `truncated` reports whether any further line existed.
 */
function boundedLogLines(text, cap) {
  const lines = [];
  let start = 0;
  let truncated = false;
  while (true) {
    if (lines.length === cap) {
      truncated = start < text.length;
      break;
    }
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      if (start < text.length) lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, nl));
    start = nl + 1;
  }
  return { lines, truncated };
}

function emitLogAnalysis(out, result, service) {
  const stdoutText = String(result?.stdout ?? "");
  const { lines: rawLines, truncated: linesTruncated } = boundedLogLines(stdoutText, LOG_LINE_CAP);
  const entries = rawLines.map(parseLogLine);
  const structured = entries.filter((entry) => entry.structured);
  const nonJson = entries.filter((entry) => !entry.structured);

  out.emit(
    "logs",
    `service=${q(service)}`,
    `lines=${q(String(rawLines.length))}`,
    `bytes=${q(String(Buffer.byteLength(stdoutText)))}`,
    `structured=${q(String(structured.length))}`,
    `nonjson=${q(String(nonJson.length))}`,
  );
  out.emit(
    "logs-truncated",
    `truncated=${q(String(result?.overflow === true || result?.timedOut === true))}`,
  );
  out.emit("log-lines-truncated", `truncated=${q(String(linesTruncated))}`);

  const levelCounts = new Map();
  const msgCounts = new Map();
  const statusCounts = new Map();
  for (const entry of structured) {
    levelCounts.set(entry.level, (levelCounts.get(entry.level) ?? 0) + 1);
    if (entry.msg) msgCounts.set(entry.msg, (msgCounts.get(entry.msg) ?? 0) + 1);
    if (entry.statusCode !== null) {
      statusCounts.set(
        String(entry.statusCode),
        (statusCounts.get(String(entry.statusCode)) ?? 0) + 1,
      );
    }
  }
  out.emit(
    "log-levels",
    ...[...levelCounts.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(0, 8)
      .map(([level, n]) => `${q(level)}=${q(String(n))}`),
  );
  for (const [msg, n] of topEntries(msgCounts, 15))
    out.emit("log-msg-count", `count=${q(String(n))}`, `msg=${q(msg)}`);
  for (const [code, n] of topEntries(statusCounts, 15))
    out.emit("log-status-count", `count=${q(String(n))}`, `code=${q(code)}`);

  const warnError = structured.filter(
    (entry) => entry.level === "warn" || entry.level === "error" || entry.level === "fatal",
  );
  out.emit("log-warn-error-count", `count=${q(String(warnError.length))}`);
  for (const entry of warnError.slice(0, 50))
    out.emit("log-line", `scope=${q("warn-error")}`, ...logEntryFields(entry));
  const first = entries.slice(0, 10);
  const last = entries.slice(-10);
  first.forEach((entry, i) =>
    out.emit(
      "log-line",
      `scope=${q("first")}`,
      `index=${q(String(i))}`,
      ...(entry.structured ? logEntryFields(entry) : [`nonjson=${q("true")}`]),
    ),
  );
  last.forEach((entry, i) =>
    out.emit(
      "log-line",
      `scope=${q("last")}`,
      `index=${q(String(entries.length - last.length + i))}`,
      ...(entry.structured ? logEntryFields(entry) : [`nonjson=${q("true")}`]),
    ),
  );
  // non-JSON lines are counted, never printed: their content is untrusted
  out.emit("log-nonjson-count", `count=${q(String(nonJson.length))}`);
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
  const payload = cut === -1 ? "" : raw.slice(cut + 1);
  let obj = null;
  if (payload.startsWith("{")) {
    const parsed = parseJsonObject(payload);
    if (parsed) obj = parsed;
  }
  if (!obj) return { structured: false, raw };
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
  return {
    structured: true,
    time: ts,
    level: levelLabel(obj.level),
    reqId,
    msg: typeof obj.msg === "string" ? obj.msg.slice(0, 120) : null,
    method: typeof rawMethod === "string" && SAFE_METHODS.has(rawMethod) ? rawMethod : null,
    url: typeof rawUrl === "string" ? urlPathOnly(rawUrl) : null,
    statusCode: Number.isInteger(rawStatusCode) ? rawStatusCode : null,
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
  if (mode !== "" && mode !== "matrix" && mode !== "finalizer-self-test") {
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
  };

  let analysis;
  let abnormal;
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
        if (logs.ok) emitLogAnalysis(out, logs.result, service);
        else {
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
    // separate abnormal-state fact
    analysis = analyzeEvidence({ record, evidence, service, knownIds, recordProblems });
    for (const trigger of analysis.unstableTriggers) {
      out.emit("restart-evidence", `kind=${q(trigger.kind)}`, ...trigger.detailParts);
    }
    out.emit(
      "verdict",
      analysis.verdict,
      ...(analysis.reason ? [`reason=${q(analysis.reason)}`] : []),
    );

    abnormal = analyzeAbnormalFinalState({ record, evidence });
    out.emit(
      "abnormal-final-state",
      String(abnormal.state === true),
      ...(abnormal.detail ? [`detail=${q(abnormal.detail)}`] : []),
    );

    if (record) {
      record.verdict = analysis.verdict;
      record.abnormalFinalState = abnormal.state === "unknown" ? null : abnormal.state === true;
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
  const exitCode = passable && !separateFailure ? 0 : 1;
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
