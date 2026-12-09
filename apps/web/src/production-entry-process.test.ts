// @vitest-environment node
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { securityHeaders } from "../server.mjs";

/**
 * Process-level coverage for the production entry: real child processes run
 * the entry's start path so SIGTERM/SIGINT drain behavior (including keep-alive
 * reaping), the bounded force-close, signal idempotency, startup exits, and the
 * default build wiring are proven end to end. Startup failures must exit
 * non-zero with the cause on stderr, while a plain import of the entry alone
 * (no build directory beside it) must exit cleanly — a static build import
 * would fail that child.
 */

const entryPath = fileURLToPath(new URL("../server.mjs", import.meta.url));
const fixturePath = fileURLToPath(new URL("./production-entry-fixture.mjs", import.meta.url));

interface ExitInfo {
  code: number | null;
  signal: string | null;
}

interface TrackedProcess {
  child: ChildProcess;
  waitForLine: (prefix: string) => Promise<string>;
  // Attached at spawn: a fast exit (reaped shutdown) must not be missed.
  exited: Promise<ExitInfo>;
}

const liveProcesses = new Map<ChildProcess, Promise<ExitInfo>>();
const tempDirs: string[] = [];

afterEach(async () => {
  for (const [child, exitInfo] of liveProcesses) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exitInfo;
    liveProcesses.delete(child);
  }
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true });
  tempDirs.length = 0;
});

function spawnTracked(command: string, args: string[], options: SpawnOptions): TrackedProcess {
  const child = spawn(command, args, options);
  const exitInfo = new Promise<ExitInfo>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  liveProcesses.set(child, exitInfo);

  const stdout = child.stdout;
  if (!stdout) throw new Error("child stdout is unavailable");
  const received: string[] = [];
  const waiters: Array<{ prefix: string; resolve: (line: string) => void }> = [];
  createInterface({ input: stdout }).on("line", (line) => {
    received.push(line);
    const waiterIndex = waiters.findIndex((waiter) => line.startsWith(waiter.prefix));
    if (waiterIndex >= 0) {
      const [waiter] = waiters.splice(waiterIndex, 1);
      if (waiter) waiter.resolve(line);
    }
  });

  return {
    child,
    waitForLine: (prefix) => {
      const buffered = received.find((line) => line.startsWith(prefix));
      if (buffered !== undefined) return Promise.resolve(buffered);
      return new Promise((resolve) => waiters.push({ prefix, resolve }));
    },
    exited: exitInfo,
  };
}

function spawnFixture(
  mode: "drain" | "hang" | "body",
  env: Record<string, string>,
): TrackedProcess {
  return spawnTracked(process.execPath, [fixturePath], {
    env: { ...process.env, FIXTURE_MODE: mode, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function captureStderr(child: ChildProcess): { drained: Promise<unknown>; text: () => string } {
  const stderr = child.stderr;
  if (!stderr) throw new Error("child stderr is unavailable");
  let errors = "";
  stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString("utf8");
  });
  // Drain before asserting: a final write can land after the exit event.
  return { drained: once(stderr, "end"), text: () => errors };
}

function copyEntryBesideStubBuild(prefix: string): { isolated: string; copiedEntry: string } {
  const isolated = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(isolated);
  const copiedEntry = join(isolated, "server.mjs");
  copyFileSync(entryPath, copiedEntry);
  // The bind and boot paths need a resolvable build beside the entry; the stub
  // keeps module loading from failing before the behavior under test.
  mkdirSync(join(isolated, "build"));
  writeFileSync(
    join(isolated, "build", "handler.js"),
    "export function handler(request, response, next) { next(); }\n",
  );
  return { isolated, copiedEntry };
}

function trailingPort(line: string): number {
  const port = Number.parseInt(line.match(/(\d+)\s*$/)?.[1] ?? "", 10);
  if (Number.isNaN(port)) throw new Error(`no port reported: ${line}`);
  return port;
}

function requestOnce(
  port: number,
  pathname: string,
): Promise<{ status: number; rawHeaders: string[]; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: pathname, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        // A socket destroyed mid-response errors the response, not the request.
        response.on("error", reject);
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            rawHeaders: response.rawHeaders,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

function requestViaAgent(
  port: number,
  pathname: string,
  agent: Agent,
  init?: { method?: string; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: pathname, method: init?.method, agent },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", reject);
    request.end(init?.body);
  });
}

function headerFields(rawHeaders: string[]): Map<string, string[]> {
  if (rawHeaders.length % 2 !== 0) throw new Error("odd rawHeaders length");
  const fields = new Map<string, string[]>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? "").toLowerCase();
    const value = rawHeaders[index + 1] ?? "";
    const values = fields.get(name) ?? [];
    values.push(value);
    fields.set(name, values);
  }
  return fields;
}

describe("the production entry's process lifecycle", () => {
  test("drains an in-flight request on sigterm and exits cleanly", async () => {
    const fixture = spawnFixture("drain", {});
    const port = trailingPort(await fixture.waitForLine("READY "));

    const responsePromise = requestOnce(port, "/drain");
    await fixture.waitForLine("REQ ");
    fixture.child.kill("SIGTERM");

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.body).toBe("drained");

    const exit = await fixture.exited;
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
  }, 15000);

  test("drains an in-flight request on sigint and exits cleanly", async () => {
    const fixture = spawnFixture("drain", {});
    const port = trailingPort(await fixture.waitForLine("READY "));

    const responsePromise = requestOnce(port, "/drain");
    await fixture.waitForLine("REQ ");
    fixture.child.kill("SIGINT");

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.body).toBe("drained");

    const exit = await fixture.exited;
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
  }, 15000);

  test("force-closes a never-ending request after the drain deadline and survives a second signal", async () => {
    const fixture = spawnFixture("hang", { SHUTDOWN_TIMEOUT: "1" });
    const port = trailingPort(await fixture.waitForLine("READY "));

    const hungRequest = requestOnce(port, "/hang").catch(() => "reset" as const);
    await fixture.waitForLine("REQ ");
    fixture.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 200));
    fixture.child.kill("SIGTERM");

    const exit = await fixture.exited;
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
    expect(await hungRequest).toBe("reset");
  }, 15000);

  test("reaps keep-alive connections during shutdown so they serve nothing new", async () => {
    const fixture = spawnFixture("drain", {});
    const port = trailingPort(await fixture.waitForLine("READY "));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    const warmup = await requestViaAgent(port, "/warmup", agent);
    expect(warmup.status).toBe(200);

    const slowResponse = requestViaAgent(port, "/drain", agent);
    await fixture.waitForLine("REQ /drain");
    fixture.child.kill("SIGTERM");

    const drained = await slowResponse;
    const drainedAt = Date.now();
    expect(drained.status).toBe(200);
    expect(drained.body).toBe("drained");

    // The request's close fires once the response has ended — the same event
    // the reap triggers on — so the second request must be refused.
    await fixture.waitForLine("REQ-CLOSED /drain");
    const second = await requestViaAgent(port, "/again", agent).then(
      (response) => `served ${response.status}`,
      (error: Error) => error.message,
    );
    expect(second).toMatch(/ECONNREFUSED|ECONNRESET|socket hang up/);

    const exit = await fixture.exited;
    expect(Date.now() - drainedAt).toBeLessThan(2000);
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
    agent.destroy();
  }, 15000);

  test("reaps a connection whose body was consumed before the response during shutdown", async () => {
    const fixture = spawnFixture("body", {});
    const port = trailingPort(await fixture.waitForLine("READY "));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    const slowResponse = requestViaAgent(port, "/body", agent, { method: "POST", body: "hello" });
    // The body is fully consumed, so the request's close has already fired —
    // only the response's close can reap this connection from here on.
    await fixture.waitForLine("REQ-CLOSED /body");
    fixture.child.kill("SIGTERM");

    const drained = await slowResponse;
    const drainedAt = Date.now();
    expect(drained.status).toBe(200);
    expect(drained.body).toBe("drained");

    await fixture.waitForLine("RES-CLOSED /body");
    const second = await requestViaAgent(port, "/again", agent).then(
      (response) => `served ${response.status}`,
      (error: Error) => error.message,
    );
    expect(second).toMatch(/ECONNREFUSED|ECONNRESET|socket hang up/);

    const exit = await fixture.exited;
    expect(Date.now() - drainedAt).toBeLessThan(2000);
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
    agent.destroy();
  }, 15000);
});

describe("the production entry module", () => {
  test("imports alone beside no build, exposes its exports, and exits promptly", async () => {
    const isolated = mkdtempSync(join(tmpdir(), "production-entry-purity-"));
    tempDirs.push(isolated);
    const copiedEntry = join(isolated, "server.mjs");
    copyFileSync(entryPath, copiedEntry);

    const purity = spawnTracked(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(pathToFileURL(copiedEntry).href)})` +
          ".then((m) => console.log(Object.keys(m).sort().join('|')))",
      ],
      // stderr is inherited: it is diagnostic only and nothing reads the pipe.
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const stdout = purity.child.stdout;
    if (!stdout) throw new Error("child stdout is unavailable");
    let output = "";
    stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const stdoutEnded = once(stdout, "end");

    const exit = await purity.exited;
    await stdoutEnded;

    expect(exit.code).toBe(0);
    expect(output.trim()).toBe(
      "applySecurityHeaders|resolveServerOptions|securityHeaders|startServer",
    );
  }, 10000);

  test("a failed start exits non-zero and reports the missing build", async () => {
    const isolated = mkdtempSync(join(tmpdir(), "production-entry-startup-"));
    tempDirs.push(isolated);
    const copiedEntry = join(isolated, "server.mjs");
    copyFileSync(entryPath, copiedEntry);

    const startup = spawnTracked(process.execPath, [copiedEntry], { cwd: isolated });
    const errors = captureStderr(startup.child);

    const exit = await startup.exited;
    await errors.drained;

    expect(exit.code).not.toBe(0);
    expect(errors.text()).toContain("ERR_MODULE_NOT_FOUND");
  }, 10000);

  test("a startup bind failure exits non-zero and reports the occupied port", async () => {
    const { isolated, copiedEntry } = copyEntryBesideStubBuild("production-entry-bind-");

    const blocker = createNetServer();
    try {
      blocker.listen(0, "127.0.0.1");
      await once(blocker, "listening");
      const address = blocker.address();
      if (!address || typeof address === "string") {
        throw new Error("blocker did not bind a TCP port");
      }

      const startup = spawnTracked(process.execPath, [copiedEntry], {
        cwd: isolated,
        env: { ...process.env, HOST: "127.0.0.1", PORT: String(address.port) },
      });
      const errors = captureStderr(startup.child);

      const exit = await startup.exited;
      await errors.drained;

      expect(exit.code).not.toBe(0);
      expect(errors.text()).toContain("EADDRINUSE");
    } finally {
      blocker.close();
    }
  }, 10000);

  test("an unparsable port exits non-zero and names the variable and value", async () => {
    const { isolated, copiedEntry } = copyEntryBesideStubBuild("production-entry-port-");

    for (const value of ["", "-1", "5173abc"]) {
      const startup = spawnTracked(process.execPath, [copiedEntry], {
        cwd: isolated,
        env: { ...process.env, HOST: "127.0.0.1", PORT: value },
      });
      const errors = captureStderr(startup.child);

      const exit = await startup.exited;
      await errors.drained;

      expect(exit.code, `PORT=${JSON.stringify(value)}`).not.toBe(0);
      expect(errors.text()).toContain(
        `Invalid value for environment variable PORT: ${JSON.stringify(value)}`,
      );
    }
  }, 10000);

  test("an invalid drain timeout exits non-zero and names the variable and value", async () => {
    const { isolated, copiedEntry } = copyEntryBesideStubBuild("production-entry-timeout-");

    for (const value of ["", "abc", "-1"]) {
      const startup = spawnTracked(process.execPath, [copiedEntry], {
        cwd: isolated,
        env: { ...process.env, HOST: "127.0.0.1", PORT: "0", SHUTDOWN_TIMEOUT: value },
      });
      const errors = captureStderr(startup.child);

      const exit = await startup.exited;
      await errors.drained;

      expect(exit.code, `SHUTDOWN_TIMEOUT=${JSON.stringify(value)}`).not.toBe(0);
      expect(errors.text()).toContain(
        `Invalid value for environment variable SHUTDOWN_TIMEOUT: ${JSON.stringify(value)}`,
      );
    }
  }, 10000);

  test("boots from its own build wiring and serves the hardened terminal 404", async () => {
    const { copiedEntry } = copyEntryBesideStubBuild("production-entry-boot-");
    // A working directory without the build proves the module-relative resolution.
    const elsewhere = mkdtempSync(join(tmpdir(), "production-entry-boot-cwd-"));
    tempDirs.push(elsewhere);

    const boot = spawnTracked(process.execPath, [copiedEntry], {
      cwd: elsewhere,
      env: { ...process.env, HOST: "127.0.0.1", PORT: "0" },
    });
    const port = trailingPort(await boot.waitForLine("Listening on "));

    const response = await requestOnce(port, "/missing");
    expect(response.status).toBe(404);
    const headers = headerFields(response.rawHeaders);
    for (const [name, value] of Object.entries(securityHeaders)) {
      expect(headers.get(name)).toEqual([value]);
    }
    expect(headers.has("content-security-policy")).toBe(false);

    boot.child.kill("SIGTERM");
    const exit = await boot.exited;
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
  }, 15000);
});
