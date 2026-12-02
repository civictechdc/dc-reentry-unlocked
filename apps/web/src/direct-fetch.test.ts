import { execSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import type { APIRequestContext, APIResponse } from "@playwright/test";
import {
  DirectFetchError,
  directApiFetch,
  fetchWireHead,
  nativeDirectFetch,
  neutralizeWorkflowCommands,
  type WireHead,
} from "../e2e/helpers/direct-fetch.ts";

/**
 * Unit coverage for the shared test-only direct-fetch helper used by the
 * e2e suites: a direct API fetch that fails reports its cause — the HTTP
 * status when the API answered, the connection failure when it did not —
 * fails on the FIRST failed fetch, and never retries that fetch. The raw
 * node:http entry additionally survives a body cut off mid-transfer by
 * reporting a classified body-transfer failure instead of hanging.
 *
 * The static checks at the bottom read the e2e source files as text (never
 * importing the Playwright modules) to keep every helper call site on the
 * shared path without a bypass or an inner retry.
 */

const UNITS_URL = "http://127.0.0.1:3000/units";

type CapturedCall = { url: string; options: Record<string, unknown> | undefined };

function apiResponseLike(spec: {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
}): APIResponse {
  const ok = spec.status >= 200 && spec.status <= 299;
  return {
    status: () => spec.status,
    statusText: () => spec.statusText ?? "",
    headers: () => spec.headers ?? {},
    ok: () => ok,
    url: () => UNITS_URL,
  } as unknown as APIResponse;
}

function contextAnswering(answer: APIResponse | Error): {
  context: APIRequestContext;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const context = {
    get: async (url: string, options?: Record<string, unknown>) => {
      calls.push({ url, options });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as APIRequestContext;
  return { context, calls };
}

function rejectionWith(code?: string, causeCode?: string): Error {
  const error = new TypeError("fetch failed (test)");
  if (code !== undefined) (error as { code?: string }).code = code;
  if (causeCode !== undefined) {
    const cause = new Error(`connect ${causeCode} (test)`);
    (cause as { code?: string }).code = causeCode;
    (error as { cause?: unknown }).cause = cause;
  }
  return error;
}

function fetchAnswering(answer: Response | Error): { fetchFn: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    calls.push(String(url));
    if (answer instanceof Error) throw answer;
    return answer;
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

async function failureOf(promise: Promise<unknown>): Promise<DirectFetchError> {
  const outcome = await promise.then(
    (value) => value,
    (error: unknown) => error,
  );
  expect(outcome, "the direct fetch was expected to fail").toBeInstanceOf(DirectFetchError);
  return outcome as DirectFetchError;
}

/** Captures process.stderr writes for one test; restore in a finally. */
function captureStderrFor(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return { lines, restore: () => (process.stderr.write = original) };
}

describe("the shared direct-fetch helper classifies a failed direct API fetch", () => {
  test("a throttled units endpoint reports HTTP 429 with its request id and is never retried", async () => {
    const { context, calls } = contextAnswering(
      apiResponseLike({
        status: 429,
        statusText: "Too Many Requests",
        headers: { "x-request-id": "card-429-1" },
      }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));

    expect(failure.class).toBe("http");
    expect(failure.status).toBe(429);
    expect(failure.requestId).toBe("card-429-1");
    expect(failure.message).toBe(
      "card helper fetch failed: HTTP 429 Too Many Requests at http://127.0.0.1:3000/units request-id=card-429-1",
    );
    expect(calls, "the first failure ends the fetch — no second attempt").toHaveLength(1);
  });

  test("another non-OK status keeps the same single-line contract for the camera helper", async () => {
    const { context, calls } = contextAnswering(
      apiResponseLike({ status: 500, statusText: "  Internal Server Error  " }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "camera helper"));

    expect(failure.class).toBe("http");
    expect(failure.status).toBe(500);
    expect(failure.message).toBe(
      "camera helper fetch failed: HTTP 500 Internal Server Error at http://127.0.0.1:3000/units",
    );
    expect(calls).toHaveLength(1);
  });

  test("a hostile request id is dropped so the failure line stays one printable sentence", async () => {
    const { context } = contextAnswering(
      apiResponseLike({
        status: 429,
        statusText: "Too Many Requests",
        headers: { "x-request-id": "::warning::evil\nforged-header" },
      }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));

    expect(failure.requestId).toBeUndefined();
    expect(failure.message).not.toContain("request-id=");
    expect(failure.message).not.toContain("evil");
    expect(failure.message).not.toContain("\n");
    expect(failure.message).toBe(
      "card helper fetch failed: HTTP 429 Too Many Requests at http://127.0.0.1:3000/units",
    );
  });

  test("a hostile status text is dropped from the failure line", async () => {
    const { context } = contextAnswering(
      apiResponseLike({ status: 502, statusText: "Bad\nGateway\tforged" }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "hover helper"));

    expect(failure.statusText).toBeUndefined();
    expect(failure.message).toBe(
      "hover helper fetch failed: HTTP 502 at http://127.0.0.1:3000/units",
    );
  });

  test("a response without a request id leaves the failure line without one", async () => {
    const { context } = contextAnswering(
      apiResponseLike({ status: 503, statusText: "Service Unavailable" }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));

    expect(failure.requestId).toBeUndefined();
    expect(failure.message).toBe(
      "card helper fetch failed: HTTP 503 Service Unavailable at http://127.0.0.1:3000/units",
    );
  });

  test("a request that never answers reports a connection failure with its error code", async () => {
    const { context, calls } = contextAnswering(rejectionWith("ECONNREFUSED"));

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "payload identity"));

    expect(failure.class).toBe("connection");
    expect(failure.code).toBe("ECONNREFUSED");
    expect(failure.status).toBeUndefined();
    expect(failure.message).toBe(
      "payload identity fetch failed: connection failure at http://127.0.0.1:3000/units code=ECONNREFUSED",
    );
    expect(calls).toHaveLength(1);
  });

  test("a rejection without a usable code reports the connection failure without inventing one", async () => {
    const { context } = contextAnswering(new TypeError("socket hung up (test)"));

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "payload identity"));

    expect(failure.class).toBe("connection");
    expect(failure.code).toBeUndefined();
    expect(failure.message).toBe(
      "payload identity fetch failed: connection failure at http://127.0.0.1:3000/units",
    );
    expect(failure.message).not.toContain("code=");
  });

  test("the identity-encoding header rides the transport call with the no-retry options", async () => {
    const { context, calls } = contextAnswering(apiResponseLike({ status: 200 }));

    await directApiFetch(context, UNITS_URL, "payload identity", {
      "accept-encoding": "identity",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(UNITS_URL);
    expect(calls[0]?.options).toEqual({
      failOnStatusCode: false,
      maxRedirects: 0,
      maxRetries: 0,
      headers: { "accept-encoding": "identity" },
    });
  });

  test("a successful response is handed back untouched for the caller's own parsing", async () => {
    const sentinel = apiResponseLike({ status: 200, headers: { "x-request-id": "ok-1" } });
    const { context, calls } = contextAnswering(sentinel);

    const response = await directApiFetch(context, UNITS_URL, "camera helper");

    expect(response).toBe(sentinel);
    expect(calls).toHaveLength(1);
  });
});

describe("workflow-command syntax never survives a failure line", () => {
  test("the neutralizer rewrites every legacy workflow command prefix to escape text", () => {
    expect(neutralizeWorkflowCommands("##[warning]a##[error]b")).toBe(
      "#\\u005b[warning]a#\\u005b[error]b",
    );
    expect(neutralizeWorkflowCommands("clean value")).toBe("clean value");
    expect(neutralizeWorkflowCommands("####[add-mask]x")).not.toContain("##[");
  });

  test("a status text carrying the legacy command prefix is dropped from the message and the field", async () => {
    const { context } = contextAnswering(
      apiResponseLike({ status: 429, statusText: "##[error]x" }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));

    expect(failure.statusText).toBeUndefined();
    expect(failure.message).toBe(
      "card helper fetch failed: HTTP 429 at http://127.0.0.1:3000/units",
    );
  });

  test("a status text carrying the modern command prefix is dropped too", async () => {
    const { context } = contextAnswering(
      apiResponseLike({ status: 500, statusText: "::warning::injected" }),
    );

    const failure = await failureOf(directApiFetch(context, UNITS_URL, "camera helper"));

    expect(failure.statusText).toBeUndefined();
    expect(failure.message).not.toContain("::warning::injected");
  });

  test("a supplementary code point escapes as a surrogate pair on the stderr line", async () => {
    const stderr = captureStderrFor();
    try {
      const { context } = contextAnswering(rejectionWith("ECONNREFUSED"));

      const failure = await failureOf(directApiFetch(context, UNITS_URL, "card \u{e0041} helper"));

      expect(failure.class).toBe("connection");
      const line = stderr.lines[0] as string;
      expect(line).toContain('label="card \\udb40\\udc41 helper"');
      expect(line).not.toContain("\\ue0041");
      expect(line).not.toContain("\u{e0041}");
    } finally {
      stderr.restore();
    }
  });
});

describe("the native fetch entry keeps the oracle's transport", () => {
  test("an oracle failure on a credential-bearing API base never echoes the query or the userinfo", async () => {
    const credentialUrl =
      "http://case-manager:hunter2@example.test:8080/units?ward=5&token=seekrit";
    const { fetchFn, calls } = fetchAnswering(
      new Response('{"units":[]}', {
        status: 500,
        statusText: "Internal Server Error",
        headers: { "x-request-id": "oracle-1" },
      }),
    );

    const failure = await failureOf(nativeDirectFetch(fetchFn, credentialUrl, "oracle"));

    expect(failure.class).toBe("http");
    expect(failure.status).toBe(500);
    expect(failure.requestId).toBe("oracle-1");
    expect(failure.message).toBe(
      "oracle fetch failed: HTTP 500 Internal Server Error at http://example.test:8080/units request-id=oracle-1",
    );
    expect(failure.message).not.toContain("hunter2");
    expect(failure.message).not.toContain("seekrit");
    expect(failure.message).not.toContain("ward=5");
    expect(calls).toEqual([credentialUrl]);
  });

  test("a connection refusal from the oracle fetch names the safe error code", async () => {
    const { fetchFn } = fetchAnswering(rejectionWith(undefined, "ECONNREFUSED"));

    const failure = await failureOf(
      nativeDirectFetch(fetchFn, "http://127.0.0.1:3000/units?ward=5", "oracle"),
    );

    expect(failure.class).toBe("connection");
    expect(failure.code).toBe("ECONNREFUSED");
    expect(failure.message).toBe(
      "oracle fetch failed: connection failure at http://127.0.0.1:3000/units code=ECONNREFUSED",
    );
  });

  test("a redirect answer is returned unfollowed and classified as an http failure", async () => {
    const seenCalls: Array<{ url: string; init: unknown }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: unknown) => {
      seenCalls.push({ url: String(url), init });
      return new Response("", {
        status: 302,
        headers: { location: "http://other.example.test/units", "x-request-id": "redirect-1" },
      });
    }) as unknown as typeof fetch;

    const failure = await failureOf(nativeDirectFetch(fetchFn, UNITS_URL, "oracle"));

    // a 3xx is classified from the answered headers itself: the entry must
    // never follow the location to another origin
    expect(failure.class).toBe("http");
    expect(failure.status).toBe(302);
    expect(failure.requestId).toBe("redirect-1");
    expect(failure.message).toBe(
      "oracle fetch failed: HTTP 302 at http://127.0.0.1:3000/units request-id=redirect-1",
    );
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]?.url).toBe(UNITS_URL);
    expect(seenCalls[0]?.init).toEqual({ redirect: "manual" });
  });

  test("a successful oracle response is handed back whole", async () => {
    const payload = JSON.stringify({ units: [{ id: "u-1" }, { id: "u-2" }] });
    const { fetchFn, calls } = fetchAnswering(new Response(payload, { status: 200 }));

    const response = await nativeDirectFetch(
      fetchFn,
      "http://127.0.0.1:3000/units?ward=5&housing-type=transitional",
      "oracle",
    );
    const units = (await response.json()) as { units: Array<{ id: string }> };

    expect(units.units.map((unit) => unit.id)).toEqual(["u-1", "u-2"]);
    expect(calls).toHaveLength(1);
  });
});

type TestServer = { server: Server; port: number };

function listeningServer(handler: RequestListener): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({ server, port });
    });
  });
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

function wireTarget(port: number): { host: string; port: number; path: string } {
  return { host: "127.0.0.1", port, path: "/units" };
}

describe("the raw wire head measures without hanging", () => {
  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** The documented consumption pattern the wire-measurement call site uses. */
  function collectEncodedBody(head: WireHead): Promise<Buffer> {
    const chunks: Buffer[] = [];
    const collected = new Promise<Buffer>((resolve) => {
      head.stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      head.stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
    return Promise.race([collected, head.transferFailure]);
  }

  test("a refusal before any answer classifies as a connection failure naming the refused code", async () => {
    const { server, port } = await listeningServer(() => {});
    await stopServer(server);

    const failure = await failureOf(
      fetchWireHead(wireTarget(port), "identity", "wire measurement"),
    );

    expect(failure.class).toBe("connection");
    expect(failure.code).toBe("ECONNREFUSED");
    expect(failure.message).toBe(
      `wire measurement fetch failed: connection failure at http://127.0.0.1:${port}/units code=ECONNREFUSED`,
    );
  });

  test("a throttled raw endpoint is classified from the headers before any body decode, exactly once", async () => {
    let requests = 0;
    const { server, port } = await listeningServer((_request, response) => {
      requests += 1;
      response.writeHead(429, { "x-request-id": "raw-429" });
      // Deliberately unparseable: classification must not need the body.
      response.end('{"units":');
    });

    try {
      const failure = await failureOf(
        fetchWireHead(wireTarget(port), "gzip, br", "wire measurement"),
      );

      expect(failure.class).toBe("http");
      expect(failure.status).toBe(429);
      expect(failure.requestId).toBe("raw-429");
      expect(failure.message).toBe(
        `wire measurement fetch failed: HTTP 429 Too Many Requests at http://127.0.0.1:${port}/units request-id=raw-429`,
      );
      expect(requests).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  test("a body cut off mid-transfer reports the retained status and request id without hanging", async () => {
    const gzipped = gzipSync(Buffer.from(JSON.stringify({ units: [{ id: "u-1" }] })));
    const { server, port } = await listeningServer((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip", "x-request-id": "mid-body-1" });
      response.write(gzipped.subarray(0, 4));
      setTimeout(() => response.socket?.destroy(), 20);
    });

    try {
      const head = await fetchWireHead(wireTarget(port), "gzip", "wire measurement");
      expect(head.status).toBe(200);

      const failure = await failureOf(head.transferFailure);

      expect(failure.class).toBe("body-transfer");
      expect(failure.status).toBe(200);
      expect(failure.requestId).toBe("mid-body-1");
      expect(failure.message).toBe(
        `wire measurement fetch failed: body-transfer failure HTTP 200 at http://127.0.0.1:${port}/units request-id=mid-body-1`,
      );
    } finally {
      await stopServer(server);
    }
  });

  test("a gzip success measures the encoded bytes on the wire in exactly one request", async () => {
    const payload = JSON.stringify({ units: [{ id: "u-1" }, { id: "u-2" }] });
    const gzipped = gzipSync(Buffer.from(payload));
    let requests = 0;
    const { server, port } = await listeningServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-encoding": "gzip", "x-request-id": "wire-gzip-1" });
      response.end(gzipped);
    });

    try {
      const head = await fetchWireHead(wireTarget(port), "gzip", "wire measurement");
      const encoded = await collectEncodedBody(head);

      expect(head.status).toBe(200);
      expect(head.encoding).toBe("gzip");
      expect(head.requestId).toBe("wire-gzip-1");
      expect(encoded.equals(gzipped)).toBe(true);
      expect(encoded.length).toBe(gzipped.length);
      const decoded = JSON.parse(gunzipSync(encoded).toString()) as { units: unknown[] };
      expect(decoded.units).toHaveLength(2);
      // A completed transfer must not also raise the body-transfer guard.
      const outcome = await Promise.race([
        head.transferFailure.then(
          () => "transfer guard fired" as const,
          () => "transfer guard fired" as const,
        ),
        delay(50).then(() => "transfer completed cleanly" as const),
      ]);
      expect(outcome).toBe("transfer completed cleanly");
      expect(requests).toBe(1);
    } finally {
      await stopServer(server);
    }
  });

  test("a brotli success measures the encoded bytes with no request id invented", async () => {
    const payload = JSON.stringify({ units: [{ id: "u-1" }, { id: "u-2" }, { id: "u-3" }] });
    const brotli = brotliCompressSync(Buffer.from(payload));
    const { server, port } = await listeningServer((_request, response) => {
      response.writeHead(200, { "content-encoding": "br" });
      response.end(brotli);
    });

    try {
      const head = await fetchWireHead(wireTarget(port), "gzip, br", "wire measurement");
      const encoded = await collectEncodedBody(head);

      expect(head.encoding).toBe("br");
      expect(head.requestId).toBeUndefined();
      expect(encoded.length).toBe(brotli.length);
      expect(encoded.equals(brotli)).toBe(true);
      expect(brotliDecompressSync(encoded).toString()).toBe(payload);
    } finally {
      await stopServer(server);
    }
  });

  test("a malformed gzip body under a 200 resolves with the raw garbage bytes instead of failing the fetch", async () => {
    const garbage = Buffer.from("this is not gzip at all");
    const { server, port } = await listeningServer((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip", "x-request-id": "bad-gzip-1" });
      response.end(garbage);
    });

    try {
      const head = await fetchWireHead(wireTarget(port), "gzip", "wire measurement");

      // the transfer itself completed: a malformed 200 body is NOT a
      // connection failure — the head resolves and the caller's decode fails
      const collected = await collectEncodedBody(head);

      expect(head.status).toBe(200);
      expect(head.encoding).toBe("gzip");
      expect(head.requestId).toBe("bad-gzip-1");
      expect(collected.equals(garbage)).toBe(true);
    } finally {
      await stopServer(server);
    }
  });
});

describe("helper failures persist for the request-budget finalizer", () => {
  const SPOOL_ENV = "COMPOSE_E2E_HELPER_FAILURES";

  const spoolDirs: string[] = [];
  afterEach(() => {
    let dir = spoolDirs.pop();
    while (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
      dir = spoolDirs.pop();
    }
  });

  function newSpoolDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "direct-fetch-spool-"));
    spoolDirs.push(dir);
    return dir;
  }

  function captureStderr(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    return { lines, restore: () => (process.stderr.write = original) };
  }

  function failureLines(stderrLines: string[]): string[] {
    return stderrLines.filter((l) => l.startsWith("direct-fetch-failure "));
  }

  function withSpool(pathValue: string | undefined, run: () => Promise<void>): Promise<void> {
    const previous = process.env[SPOOL_ENV];
    if (pathValue === undefined) delete process.env[SPOOL_ENV];
    else process.env[SPOOL_ENV] = pathValue;
    return run().finally(() => {
      if (previous === undefined) delete process.env[SPOOL_ENV];
      else process.env[SPOOL_ENV] = previous;
    });
  }

  function lastSpoolPath(): string {
    return path.join(spoolDirs.at(-1) as string, "helper-failures.ndjson");
  }

  function spoolRecords(filePath: string): Array<Record<string, unknown>> {
    return readFileSync(filePath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  test("a throttled fetch appends exactly one schema-valid record and one stderr line", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(
        apiResponseLike({
          status: 429,
          statusText: "Too Many Requests",
          headers: {
            "x-request-id": "card-429-1",
            "x-ratelimit-limit": "100000",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "59",
            "retry-after": "59",
          },
        }),
      );

      await withSpool(lastSpoolPath(), async () => {
        await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
      });

      const records = spoolRecords(lastSpoolPath());
      expect(records).toHaveLength(1);
      const record = records[0] as Record<string, unknown>;
      expect(record.schema).toBe(1);
      expect(typeof record.utc).toBe("string");
      expect(Number.isFinite(Date.parse(record.utc as string))).toBe(true);
      expect(record.label).toBe("card helper");
      expect(record.class).toBe("http");
      expect(record.status).toBe(429);
      expect(record.requestId).toBe("card-429-1");
      expect(record.location).toBe("http://127.0.0.1:3000/units");
      expect(record.code).toBe(null);
      expect(record.limiter).toEqual({
        limit: 100000,
        remaining: 0,
        reset: 59,
        retryAfter: 59,
      });
      const lines = failureLines(stderr.lines);
      expect(lines).toHaveLength(1);
      const line = lines[0] as string;
      // meaningful shape check: the whole line after the fixed prefix is a
      // space-separated list of quoted key="value" tokens (escaped quotes
      // allowed), so no value can forge extra bare tokens on the line
      expect(line).toMatch(
        /^direct-fetch-failure (?:[A-Za-z]+="(?:[^"\\]|\\.)*")(?: (?:[A-Za-z]+="(?:[^"\\]|\\.)*"))*\n?$/,
      );
      expect(line).toContain('class="http"');
      expect(line).toContain('status="429"');
      expect(line).toContain('requestId="card-429-1"');
    } finally {
      stderr.restore();
    }
  });

  test("limiter numerics ride the record only when each raw header is a plain integer", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(
        apiResponseLike({
          status: 429,
          headers: {
            "x-ratelimit-limit": "-5",
            "x-ratelimit-remaining": "abc",
            "x-ratelimit-reset": "9999999999",
            "retry-after": "42",
          },
        }),
      );

      await withSpool(lastSpoolPath(), async () => {
        await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
      });

      const limiterRecord = spoolRecords(lastSpoolPath())[0] as Record<string, unknown>;
      expect(limiterRecord.limiter).toEqual({
        limit: null,
        remaining: null,
        reset: null,
        retryAfter: 42,
      });
      expect(failureLines(stderr.lines)[0]).toContain('limiterRetryAfter="42"');
      expect(failureLines(stderr.lines)[0]).not.toContain("limiterLimit=");
    } finally {
      stderr.restore();
    }
  });

  test("an unwritable spool path never throws and never changes the outcome", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));

      await withSpool(
        path.join(lastSpoolPath(), "unwritable", "helper-failures.ndjson"),
        async () => {
          const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
          expect(failure.class).toBe("http");
          expect(failure.status).toBe(429);
        },
      );

      expect(failureLines(stderr.lines)).toHaveLength(1);
      expect(() => spoolRecords(lastSpoolPath())).toThrow();
    } finally {
      stderr.restore();
    }
  });

  test("a hostile label stays one escaped stderr line and one valid json record", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(
        apiResponseLike({ status: 429, headers: { "x-request-id": "hostile-1" } }),
      );

      await withSpool(lastSpoolPath(), async () => {
        await failureOf(
          directApiFetch(context, UNITS_URL, 'card "::error::x" helper\nsecond line'),
        );
      });

      const lines = failureLines(stderr.lines);
      expect(lines).toHaveLength(1);
      const line = lines[0] as string;
      expect(line.endsWith("\n")).toBe(true);
      expect(line.split("\n")).toHaveLength(2);
      expect(line).toContain('label="card \\"::error::x\\" helper\\nsecond line"');
      const records = spoolRecords(lastSpoolPath());
      expect(records).toHaveLength(1);
      const record = records[0] as Record<string, unknown>;
      expect(record).toBeDefined();
      expect(record.label).toBe('card "::error::x" helper\nsecond line');
    } finally {
      stderr.restore();
    }
  });

  test("a mid-transfer body cut persists the body-transfer failure exactly once", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    const gzipped = gzipSync(Buffer.from(JSON.stringify({ units: [{ id: "u-1" }] })));
    const { server, port } = await listeningServer((_request, response) => {
      response.writeHead(200, { "content-encoding": "gzip", "x-request-id": "mid-body-2" });
      response.write(gzipped.subarray(0, 4));
      setTimeout(() => response.socket?.destroy(), 20);
    });

    try {
      await withSpool(lastSpoolPath(), async () => {
        const head = await fetchWireHead(wireTarget(port), "gzip", "wire measurement");
        await failureOf(head.transferFailure);
      });

      const records = spoolRecords(lastSpoolPath());
      expect(records).toHaveLength(1);
      const record = records[0] as Record<string, unknown>;
      expect(record).toBeDefined();
      expect(record.class).toBe("body-transfer");
      expect(record.status).toBe(200);
      expect(record.requestId).toBe("mid-body-2");
      expect(record.limiter).toBe(null);
      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      stderr.restore();
      await stopServer(server);
    }
  });

  test("a TCP reset after a resolved head persists the body-transfer failure exactly once", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const { server, port } = await listeningServer((_request, response) => {
      response.writeHead(200, { "x-request-id": "reset-mid-body-1" });
      response.write("partial");
      // RST mid-body: node can surface the reset on the REQUEST after the
      // response was received — that late error must not classify again
      setTimeout(() => response.socket?.resetAndDestroy(), 20);
    });

    try {
      await withSpool(lastSpoolPath(), async () => {
        const head = await fetchWireHead(wireTarget(port), "identity", "wire measurement");
        expect(head.status).toBe(200);
        expect(head.requestId).toBe("reset-mid-body-1");

        const failure = await failureOf(head.transferFailure);

        expect(failure.class).toBe("body-transfer");
        expect(failure.status).toBe(200);
        expect(failure.requestId).toBe("reset-mid-body-1");
        // the late request-side error fires around here: give it its beat
        await new Promise((resolve) => setTimeout(resolve, 80));
      });

      const records = spoolRecords(lastSpoolPath());
      expect(records, "exactly one persisted failure for the whole fetch").toHaveLength(1);
      expect((records[0] as Record<string, unknown>).class).toBe("body-transfer");
      expect(failureLines(stderr.lines)).toHaveLength(1);
      // the rejection is consumed above; nothing may escape unhandled
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      stderr.restore();
      await stopServer(server);
    }
  });

  test("a symlink planted at the spool path is never written through", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const target = `${lastSpoolPath()}.target`;
      writeFileSync(target, "untouched\n");
      symlinkSync(target, lastSpoolPath());
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));

      await withSpool(lastSpoolPath(), async () => {
        const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
        expect(failure.class).toBe("http");
      });

      // the write refused to follow the link: the target is untouched and the
      // never-throw guard kept the fetch outcome unchanged
      expect(readFileSync(target, "utf8")).toBe("untouched\n");
      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      stderr.restore();
    }
  });

  test("a hostile code never reaches the error's message or its code field", () => {
    const error = new DirectFetchError({
      label: "card helper",
      class: "connection",
      status: undefined,
      statusText: undefined,
      requestId: undefined,
      location: "http://127.0.0.1:3000/units",
      code: "ECONN\nREFUSED",
    });
    const lowercase = new DirectFetchError({
      label: "card helper",
      class: "connection",
      status: undefined,
      statusText: undefined,
      requestId: undefined,
      location: "http://127.0.0.1:3000/units",
      code: "econnrefused",
    });

    expect(error.code).toBeUndefined();
    expect(error.message).not.toContain("code=");
    expect(error.message).not.toContain("\n");
    expect(lowercase.code).toBeUndefined();
    expect(lowercase.message).not.toContain("code=");
  });

  test("a workflow-command marker in a caller label never reaches the error message", () => {
    const error = new DirectFetchError({
      label: "card ##[error]x helper",
      class: "http",
      status: 429,
      statusText: undefined,
      requestId: undefined,
      location: "http://127.0.0.1:3000/units",
      code: undefined,
    });

    // the assembled single-line message goes through the same
    // workflow-command neutralizer as the stderr line: a caller-supplied
    // label carrying `##[` cannot forge a runner command through
    // Playwright's failure report
    expect(error.message).toContain("#\\u005b[error]x");
    expect(error.message).not.toContain("##[");
  });

  test("an over-long or non-ASCII status text is dropped from the failure", async () => {
    const { context } = contextAnswering(
      apiResponseLike({ status: 502, statusText: `${"A".repeat(61)} tail` }),
    );
    const nonAscii = contextAnswering(
      apiResponseLike({ status: 503, statusText: "Service Unavailable \u2013 \u00fcbervalid" }),
    );

    const longFailure = await failureOf(directApiFetch(context, UNITS_URL, "hover helper"));
    const nonAsciiFailure = await failureOf(
      directApiFetch(nonAscii.context, UNITS_URL, "hover helper"),
    );

    expect(longFailure.statusText).toBeUndefined();
    expect(longFailure.message).toBe(
      "hover helper fetch failed: HTTP 502 at http://127.0.0.1:3000/units",
    );
    expect(nonAsciiFailure.statusText).toBeUndefined();
    expect(nonAsciiFailure.message).toBe(
      "hover helper fetch failed: HTTP 503 at http://127.0.0.1:3000/units",
    );
    expect(longFailure.message).not.toContain("tail");
    expect(nonAsciiFailure.message).not.toContain("\u00fcber");
  });

  test("a bidirectional override in a spool-visible string is escaped on the stderr line", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));
      const overriding = 'card "evil\u202eoverride" helper';

      await withSpool(lastSpoolPath(), async () => {
        await failureOf(directApiFetch(context, UNITS_URL, overriding));
      });

      const line = failureLines(stderr.lines)[0] as string;
      expect(line).toBeDefined();
      expect(line).toContain("\\u202e");
      expect(line).not.toContain("\u202e");
      const record = spoolRecords(lastSpoolPath())[0] as Record<string, unknown>;
      expect(record.label).toBe(overriding);
    } finally {
      stderr.restore();
    }
  });

  test("tag characters and zero-width spies in a spool-visible string are escaped on the stderr line", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));
      const spied = 'card "hidden\u{e0041}tag\u200bspies\u2060here" helper';

      await withSpool(lastSpoolPath(), async () => {
        await failureOf(directApiFetch(context, UNITS_URL, spied));
      });

      const line = failureLines(stderr.lines)[0] as string;
      expect(line).toBeDefined();
      // the Unicode tag character escapes as its real surrogate pair
      expect(line).toContain("\\udb40\\udc41");
      expect(line).not.toContain("\\ue0041");
      expect(line).toContain("\\u200b");
      expect(line).toContain("\\u2060");
      expect(line).not.toContain("\u{e0041}");
      expect(line).not.toContain("\u200b");
      expect(line).not.toContain("\u2060");
    } finally {
      stderr.restore();
    }
  });

  test("a fifo planted at the spool path fails fast instead of blocking the classification", async (ctx) => {
    newSpoolDir();
    const fifoPath = path.join(spoolDirs.at(-1) as string, "planted.fifo");
    let fifoUsable = false;
    try {
      execSync(`mkfifo ${JSON.stringify(fifoPath)}`, { stdio: "ignore" });
      fifoUsable = lstatSync(fifoPath).isFIFO();
    } catch {
      fifoUsable = false;
    }
    if (!fifoUsable) {
      ctx.skip();
      return;
    }
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(rejectionWith("ECONNREFUSED"));

      // O_NONBLOCK makes the planted-fifo open fail fast (ENXIO, no reader)
      // instead of hanging the worker on the append
      await withSpool(fifoPath, async () => {
        const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
        expect(failure.class).toBe("connection");
      });

      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      stderr.restore();
    }
  }, 5000);

  test("a fifo with a live reader at the spool path receives no spool bytes", async (ctx) => {
    newSpoolDir();
    const fifoPath = path.join(spoolDirs.at(-1) as string, "reader.fifo");
    let fifoUsable = false;
    try {
      execSync(`mkfifo ${JSON.stringify(fifoPath)}`, { stdio: "ignore" });
      fifoUsable = lstatSync(fifoPath).isFIFO();
    } catch {
      fifoUsable = false;
    }
    if (!fifoUsable) {
      ctx.skip();
      return;
    }
    const stderr = captureStderr();
    // a non-blocking reader keeps the fifo open for writers: if the helper
    // ever wrote, the bytes would arrive here
    const readFd = openSync(fifoPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));

      await withSpool(fifoPath, async () => {
        const failure = await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
        expect(failure.class).toBe("http");
      });
      // any stray write would already sit in the pipe; give it a beat
      await new Promise((resolve) => setTimeout(resolve, 50));

      // a non-regular file is closed and never written: the non-blocking
      // read finds zero bytes (EAGAIN surfaces as a throw, also zero bytes)
      let received = Buffer.alloc(0);
      try {
        const chunk = Buffer.alloc(256);
        received = chunk.subarray(0, readSync(readFd, chunk));
      } catch {
        received = Buffer.alloc(0);
      }
      expect(received.length, "a fifo reader must receive no spool bytes").toBe(0);
      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      closeSync(readFd);
      stderr.restore();
    }
  }, 5000);

  test("a connection failure persists a record without limiter numerics or a request id", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(rejectionWith("ECONNREFUSED"));

      await withSpool(lastSpoolPath(), async () => {
        const failure = await failureOf(directApiFetch(context, UNITS_URL, "payload identity"));
        expect(failure.class).toBe("connection");
      });

      const records = spoolRecords(lastSpoolPath());
      expect(records).toHaveLength(1);
      const record = records[0] as Record<string, unknown>;
      expect(record).toBeDefined();
      expect(record.class).toBe("connection");
      expect(record.status).toBe(null);
      expect(record.requestId).toBe(null);
      expect(record.code).toBe("ECONNREFUSED");
      expect(record.limiter).toBe(null);
      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      stderr.restore();
    }
  });

  test("no spool file is written while the stderr line still lands when the env is unset", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { context } = contextAnswering(apiResponseLike({ status: 429 }));

      await withSpool(undefined, async () => {
        await failureOf(directApiFetch(context, UNITS_URL, "card helper"));
      });

      expect(failureLines(stderr.lines)).toHaveLength(1);
      expect(() => spoolRecords(lastSpoolPath())).toThrow();
    } finally {
      stderr.restore();
    }
  });

  test("the native fetch entry persists through the same single write", async () => {
    newSpoolDir();
    const stderr = captureStderr();
    try {
      const { fetchFn } = fetchAnswering(
        new Response("{}", { status: 429, headers: { "x-request-id": "oracle-429" } }),
      );

      await withSpool(lastSpoolPath(), async () => {
        const failure = await failureOf(nativeDirectFetch(fetchFn, UNITS_URL, "oracle"));
        expect(failure.requestId).toBe("oracle-429");
      });

      const records = spoolRecords(lastSpoolPath());
      expect(records).toHaveLength(1);
      const record = records[0] as Record<string, unknown>;
      expect(record).toBeDefined();
      expect(record.label).toBe("oracle");
      expect(record.status).toBe(429);
      expect(failureLines(stderr.lines)).toHaveLength(1);
    } finally {
      stderr.restore();
    }
  });
});

describe("the e2e helpers stay on the shared direct-fetch path", () => {
  function source(relativePath: string): string {
    return readFileSync(new URL(relativePath, import.meta.url), "utf8");
  }

  /** Every .ts file under e2e/, walked with readdirSync — never imported. */
  function e2eTreeSources(): Array<[string, string]> {
    // keep the base in a variable: a literal second argument would trip
    // vite's static asset transform and hand back a non-file URL
    const moduleUrl = import.meta.url;
    const rootDir = fileURLToPath(new URL("../e2e/", moduleUrl));
    const files: Array<[string, string]> = [];
    const walk = (dir: string, rel: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        const childPath = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(childPath, childRel);
        else if (entry.isFile() && entry.name.endsWith(".ts")) {
          files.push([`e2e/${childRel}`, readFileSync(childPath, "utf8")]);
        }
      }
    };
    walk(rootDir, "");
    return files;
  }

  /**
   * The two named files talk to a server without the shared helper on
   * purpose and stay outside the whole-tree denylist.
   */
  const EXEMPT_FILES: Record<string, string> = {
    "e2e/preview-headers.spec.ts":
      "probes the web origin's production build and is excluded from the CI matrix",
    "e2e/walkthrough.capture.ts":
      "standalone readiness polling, deliberately outside the direct-API-fetch set",
  };
  const HELPER_MODULE = "e2e/helpers/direct-fetch.ts";

  const TREE_DENYLIST_SUBSTRINGS = [
    "http.request(",
    "http.get(",
    "https.request(",
    "https.get(",
    ".request.get(",
    ".request.post(",
    ".request.put(",
    ".request.patch(",
    ".request.delete(",
    ".request.head(",
    ".request.fetch(",
    "globalThis.fetch(",
    "window.fetch(",
    ".newContext(",
  ];
  const TREE_DENYLIST_PATTERNS: Array<[string, RegExp]> = [
    ["an import of node:http/node:https", /(^|\n)\s*import\b[^;\n]*["']node:https?["']/],
    ["an import of undici", /(^|\n)\s*import\b[^;\n]*["']undici/],
    ["a require of node:http/node:https", /(?:^|\n|[;(])\s*require\s*\(\s*["']node:https?["']/],
    ["a dynamic import of node:http/node:https", /\bimport\s*\(\s*["']node:https?["']/],
    // a fetch( not preceded by an identifier character or a dot, so
    // directApiFetch( and nativeDirectFetch( never match
    ["a bare fetch( call", /(?<![A-Za-z0-9_$.])fetch\(/],
  ];

  const HELPER_CALL_PATTERN = /\b(?:directApiFetch|nativeDirectFetch|fetchWireHead)\(/;
  const STATEMENT_LEVEL_CALL =
    /^\s*(const [A-Za-z_$][\w$]* = )?await (directApiFetch|nativeDirectFetch|fetchWireHead)\(/;

  /**
   * Reads one quoted literal (", ' or `) starting at `start`, escape-aware;
   * the scan is string-aware enough for the checked sources, which hold no
   * nested-template interpolations with their own quotes.
   */
  function readQuoted(sourceText: string, start: number): string {
    const quote = sourceText[start] as string;
    let i = start + 1;
    while (i < sourceText.length) {
      const ch = sourceText[i] as string;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) return sourceText.slice(start, i + 1);
      i += 1;
    }
    return sourceText.slice(start);
  }

  /**
   * Strips line comments and block comments from a source text while
   * leaving quoted strings intact, so a slash-slash inside a string (a URL,
   * say) is never treated as a comment and a comment can never trip a
   * denylist pattern.
   */
  function stripComments(sourceText: string): string {
    let out = "";
    let i = 0;
    while (i < sourceText.length) {
      const ch = sourceText[i] as string;
      if (ch === "/" && sourceText[i + 1] === "/") {
        while (i < sourceText.length && sourceText[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && sourceText[i + 1] === "*") {
        const end = sourceText.indexOf("*/", i + 2);
        i = end === -1 ? sourceText.length : end + 2;
        out += " ";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        const literal = readQuoted(sourceText, i);
        out += literal;
        i += literal.length;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  /** Replaces each quoted literal with an empty pair, keeping line shape. */
  function stripStringLiterals(line: string): string {
    let out = "";
    let i = 0;
    while (i < line.length) {
      const ch = line[i] as string;
      if (ch === '"' || ch === "'" || ch === "`") {
        out += '""';
        i += readQuoted(line, i).length;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  /** Bounds a balanced `{...}` body from a known opener index. */
  function balancedBodyFrom(file: string, openerIndex: number, label: string): string {
    let depth = 0;
    for (let scan = openerIndex; scan < file.length; scan++) {
      const character = file[scan];
      if (character === "{") depth += 1;
      if (character === "}") {
        depth -= 1;
        if (depth === 0) return file.slice(openerIndex, scan + 1);
      }
    }
    throw new Error(`could not bound the body of ${label}`);
  }

  /** Bounds a named function declaration's body by balanced braces. */
  function functionBody(file: string, name: string): string {
    const declaration = file.indexOf(`function ${name}(`);
    expect(declaration, `${name} is expected to be declared in the checked source`).toBeGreaterThan(
      -1,
    );
    // Walk past the parameter list, then past the return-type annotation
    // (angle-bracket aware, so Promise<{...}> braces stay skipped); the
    // first brace outside those angles is the body opener.
    let index = file.indexOf("(", declaration);
    let parenDepth = 0;
    for (; index < file.length; index++) {
      const character = file[index];
      if (character === "(") parenDepth += 1;
      if (character === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) break;
      }
    }
    let angleDepth = 0;
    let openerIndex = -1;
    for (; index < file.length; index++) {
      const character = file[index];
      if (character === "<") angleDepth += 1;
      if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
      if (character === "{" && angleDepth === 0) {
        openerIndex = index;
        break;
      }
    }
    expect(openerIndex, `${name}'s body opener was found`).toBeGreaterThan(declaration);
    return balancedBodyFrom(file, openerIndex, name);
  }

  /**
   * Bounds an arrow-function body: the first `{` after the first `=>` that
   * follows the anchor (parameter destructures sit before the arrow, so the
   * body opener is unambiguous for the checked call sites).
   */
  function arrowBodyAfterAnchor(file: string, anchor: string, label: string): string {
    const at = file.indexOf(anchor);
    expect(at, `${label}'s anchor was found`).toBeGreaterThan(-1);
    const arrow = file.indexOf("=>", at);
    expect(arrow, `${label}'s arrow was found`).toBeGreaterThan(at);
    const opener = file.indexOf("{", arrow);
    expect(opener, `${label}'s body opener was found`).toBeGreaterThan(arrow);
    return balancedBodyFrom(file, opener, label);
  }

  /**
   * The innermost enclosing `{` block of a substring's position: a forward
   * scan with an opener stack, skipping comments and quoted strings (the
   * equivalent of a backward brace-depth walk, and immune to braces inside
   * strings or comments). Returns the opener's offset in the body text.
   */
  function innermostBlockOpenerOffset(body: string, needle: string, label: string): number {
    const at = body.indexOf(needle);
    expect(at, `${label}'s helper call line was found in its body`).toBeGreaterThan(-1);
    const openers: number[] = [];
    let i = 0;
    while (i < at) {
      const ch = body[i] as string;
      if (ch === "/" && body[i + 1] === "/") {
        const nl = body.indexOf("\n", i);
        i = nl === -1 ? body.length : nl + 1;
        continue;
      }
      if (ch === "/" && body[i + 1] === "*") {
        const end = body.indexOf("*/", i + 2);
        i = end === -1 ? body.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        i += readQuoted(body, i).length;
        continue;
      }
      if (ch === "{") openers.push(i);
      if (ch === "}") openers.pop();
      i += 1;
    }
    const opener = openers.at(-1);
    expect(opener, `${label}'s helper call sits inside a {...} block`).toBeDefined();
    return opener as number;
  }

  /** The full source line containing a body offset (bodies start mid-line). */
  function enclosingHeaderLine(fileSource: string, body: string, openerOffset: number): string {
    const bodyStart = fileSource.indexOf(body);
    expect(bodyStart, "the checked body is a slice of its source file").toBeGreaterThan(-1);
    const openerInFile = bodyStart + openerOffset;
    const lineStart = fileSource.lastIndexOf("\n", openerInFile) + 1;
    const nl = fileSource.indexOf("\n", openerInFile);
    return fileSource.slice(lineStart, nl === -1 ? undefined : nl);
  }

  /**
   * What may never enclose a helper call: the innermost block must be the
   * function/test callback itself — never a loop, a catch, an expect.poll
   * retry callback, a .then( callback, a toPass retry, or an expect(
   * wrapper.
   */
  const FORBIDDEN_ENCLOSING_HEADERS: Array<[string, RegExp]> = [
    ["a for loop", /\bfor\s*\(/],
    ["a while loop", /\bwhile\s*\(/],
    ["a do-while loop", /\bdo\s*\{/],
    ["a catch block", /\bcatch\s*\(/],
    ["an expect.poll retry callback", /expect\.poll\s*\(/],
    ["a .then( callback", /\.then\s*\(/],
    ["a toPass retry", /toPass\s*\(/],
    ["an expect( wrapper", /\bexpect\s*\(/],
  ];

  function assertHelperCallEnclosingBlock(
    relativePath: string,
    label: string,
    fileSource: string,
    body: string,
    callLine: string,
  ): void {
    const opener = innermostBlockOpenerOffset(body, callLine, label);
    const header = stripStringLiterals(enclosingHeaderLine(fileSource, body, opener)).trim();
    expect(
      header.endsWith("{"),
      `${label}'s helper call sits directly in a block whose header line ends with {: ${header}`,
    ).toBe(true);
    for (const [name, pattern] of FORBIDDEN_ENCLOSING_HEADERS) {
      expect(
        pattern.test(header),
        `${label}'s helper call (${relativePath}) is enclosed by ${name} — only the function/test callback itself may enclose it (header: ${header})`,
      ).toBe(false);
    }
  }

  /**
   * One call site's contract: exactly one helper call, written at statement
   * level (never as an expect/toPass/poll argument), with no catch, no
   * toPass retry, no wait on the call's statement chain, and the innermost
   * enclosing block of the call is the function/test callback itself.
   */
  function assertSingleHelperCallSite(
    relativePath: string,
    label: string,
    fileSource: string,
    body: string,
  ): void {
    const callCount = (body.match(new RegExp(HELPER_CALL_PATTERN.source, "g")) ?? []).length;
    expect(callCount, `${label} (${relativePath}) makes exactly one helper call`).toBe(1);
    const statementLines = body.split("\n").filter((line) => STATEMENT_LEVEL_CALL.test(line));
    expect(
      statementLines,
      `${label} (${relativePath}) calls the helper at statement level`,
    ).toHaveLength(1);
    const statementStart = body.indexOf(statementLines[0] as string);
    const statementEnd = body.indexOf(";", statementStart) + 1;
    const statement = body.slice(statementStart, statementEnd);
    expect(statement, `${label}'s helper statement chain never waits`).not.toContain(
      "waitForTimeout",
    );
    expect(body, `${label} swallows no failure with a catch`).not.toMatch(/\bcatch\b/);
    expect(body, `${label} never retries through a toPass poll`).not.toContain("toPass(");
    assertHelperCallEnclosingBlock(relativePath, label, fileSource, body, statementLines[0] ?? "");
  }

  test("no e2e source outside the named exemptions reaches the API with a raw transport", () => {
    for (const [file, content] of e2eTreeSources()) {
      if (file === HELPER_MODULE) continue; // the helper owns the raw transports; checked separately below
      if (file in EXEMPT_FILES) continue;
      // comments carry no behavior: strip them (string-aware, so a `//`
      // inside a quoted URL is not a comment) before any denylist scan
      const scanned = stripComments(content);
      for (const bypass of TREE_DENYLIST_SUBSTRINGS) {
        expect(
          scanned.includes(bypass),
          `${file} uses ${bypass} — the shared helper owns the transports`,
        ).toBe(false);
      }
      for (const [name, pattern] of TREE_DENYLIST_PATTERNS) {
        expect(
          pattern.test(scanned),
          `${file} uses ${name} — the shared helper owns the transports`,
        ).toBe(false);
      }
    }
  });

  test("each direct api call site makes exactly one statement-level helper call with no retry shell", () => {
    const mapStepsSource = source("../e2e/steps/map.steps.ts");
    const mapLabelSource = source("../e2e/map-label.spec.ts");
    const dismissalSource = source("../e2e/map-dismissal.spec.ts");
    const perfSource = source("../e2e/perf-payload.spec.ts");
    const filterSource = source("../e2e/steps/filter.steps.ts");
    assertSingleHelperCallSite(
      "e2e/steps/map.steps.ts",
      "unitBehindFirstCard",
      mapStepsSource,
      functionBody(mapStepsSource, "unitBehindFirstCard"),
    );
    // canvasPinToHover keeps its expect.poll on the data-pin-points
    // attribute — only the helper call carries the contract below
    assertSingleHelperCallSite(
      "e2e/map-label.spec.ts",
      "canvasPinToHover",
      mapLabelSource,
      functionBody(mapLabelSource, "canvasPinToHover"),
    );
    assertSingleHelperCallSite(
      "e2e/map-dismissal.spec.ts",
      "threeDistinctPinCards",
      dismissalSource,
      functionBody(dismissalSource, "threeDistinctPinCards"),
    );
    assertSingleHelperCallSite(
      "e2e/perf-payload.spec.ts",
      "measureWire",
      perfSource,
      functionBody(perfSource, "measureWire"),
    );
    assertSingleHelperCallSite(
      "e2e/perf-payload.spec.ts",
      "the payload identity test",
      perfSource,
      arrowBodyAfterAnchor(
        perfSource,
        "units payload stays within the per-1000-units budget",
        "the payload identity test",
      ),
    );
    assertSingleHelperCallSite(
      "e2e/steps/filter.steps.ts",
      "the oracle step",
      filterSource,
      arrowBodyAfterAnchor(
        filterSource,
        "map pins and card list both reflect exactly the matching units",
        "the oracle step",
      ),
    );
    // completeness anchor: the walked tree holds exactly the six enumerated
    // call sites — a new or renamed call site fails here until it is
    // enumerated above and checked against the contract
    const walkedCallCount = e2eTreeSources()
      .filter(([file]) => file !== HELPER_MODULE)
      .reduce(
        (total, [, content]) =>
          total +
          (stripComments(content).match(new RegExp(HELPER_CALL_PATTERN.source, "g")) ?? []).length,
        0,
      );
    expect(
      walkedCallCount,
      "every helper call site in the walked tree is enumerated and checked above",
    ).toBe(6);
  });

  test("the helper module stays free of Playwright runtime imports, test registration and step registration", () => {
    const helper = source("../e2e/helpers/direct-fetch.ts");
    for (const line of helper.split("\n")) {
      if (line.includes("@playwright/test")) {
        expect(
          line.trim().startsWith("import type"),
          `only type-only Playwright imports are allowed, found: ${line.trim()}`,
        ).toBe(true);
      }
    }
    // Method calls like RegExp.prototype.test( are legitimate plumbing;
    // only unqualified runner registration calls are forbidden here.
    expect(helper).not.toMatch(/(?<!\.)\btest\(/);
    expect(helper).not.toMatch(/(?<!\.)\bexpect\(/);
    expect(helper).not.toMatch(/(?<!\.)\bdescribe\(/);
    expect(helper).not.toMatch(/(?<!\.)\bit\(/);
    expect(helper).not.toMatch(/\btest\.describe\(/);
    expect(helper).not.toMatch(/\btest\.skip\(/);
    expect(helper).not.toMatch(/\btest\.only\(/);
    expect(helper).not.toMatch(/\bexpect\.extend\(/);
    expect(helper).not.toMatch(/(?<!\.)\bstep\(/);
  });
});
