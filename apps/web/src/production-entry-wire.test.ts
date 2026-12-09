// @vitest-environment node
import { request as httpRequest } from "node:http";
import { describe, expect, test, vi } from "vitest";
import { securityHeaders, startServer, type EntryHandler } from "../server.mjs";

/**
 * Wire and close-behavior coverage for the production entry: a real loopback
 * server with an injected stub handler must carry exactly one field per
 * hardening header on every response shape (plain 200, adapter-style
 * writeHead 304, terminal 404) without a Content Security Policy, and a
 * normal close must cancel the force-close deadline instead of firing it.
 */

const stubHandler: EntryHandler = (request, response, next) => {
  const pathname = new URL(request.url ?? "/", "http://loopback").pathname;
  if (pathname === "/immutable") {
    // Adapter-node's static sender answers revalidation exactly like this.
    response.writeHead(304, {
      etag: '"immutable-etag"',
      "cache-control": "public, max-age=31536000, immutable",
    });
    response.end();
    return;
  }
  if (pathname === "/page") {
    // Mimics the SvelteKit hook re-setting one of the six later in the chain.
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.statusCode = 200;
    response.end("page");
    return;
  }
  next();
};

interface WireResponse {
  status: number;
  rawHeaders: string[];
  body: string;
}

function requestOnce(port: number, pathname: string): Promise<WireResponse> {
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

describe("the production entry on the wire", () => {
  test("carries exactly one field per hardening header on 200, 304, and terminal 404 responses", async () => {
    const { server } = await startServer({ handler: stubHandler, host: "127.0.0.1", port: 0 });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("server did not report a port");
    }
    const { port } = address;

    try {
      for (const expected of [
        { pathname: "/page", status: 200, body: "page" },
        { pathname: "/immutable", status: 304, body: "" },
        { pathname: "/missing", status: 404, body: "" },
      ]) {
        const response = await requestOnce(port, expected.pathname);
        expect(response.status).toBe(expected.status);
        expect(response.body).toBe(expected.body);

        const fields = headerFields(response.rawHeaders);
        for (const [name, value] of Object.entries(securityHeaders)) {
          expect(fields.get(name)).toEqual([value]);
        }
        expect(fields.has("content-security-policy")).toBe(false);
        if (expected.pathname === "/immutable") {
          // writeHead metadata and the pre-set baseline coexist, each once.
          expect(fields.get("cache-control")).toEqual(["public, max-age=31536000, immutable"]);
          expect(fields.get("etag")).toEqual(['"immutable-etag"']);
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("cancels the force-close deadline when the server closes normally", async () => {
    const { server, shutdown } = await startServer({
      handler: () => {},
      host: "127.0.0.1",
      port: 0,
      shutdownTimeout: 1,
    });
    const forceClose = vi.spyOn(server, "closeAllConnections").mockImplementation(() => {});

    shutdown();
    // A connectionless close completes immediately; the one-second deadline
    // must have been cleared by then instead of firing past it.
    await new Promise((resolve) => setTimeout(resolve, 1200));

    expect(forceClose).not.toHaveBeenCalled();
  }, 10000);

  test("closes the server once when shutdown is called twice", async () => {
    const { server, shutdown } = await startServer({
      handler: () => {},
      host: "127.0.0.1",
      port: 0,
      shutdownTimeout: 1,
    });
    const close = vi.spyOn(server, "close");

    shutdown();
    shutdown();

    expect(close).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => server.once("close", resolve));
  });

  test("injected bind options ignore an invalid ambient port", async () => {
    const originalPort = process.env.PORT;
    process.env.PORT = "not-a-port";
    try {
      const { server } = await startServer({ handler: () => {}, host: "127.0.0.1", port: 0 });
      await new Promise((resolve) => server.close(resolve));
    } finally {
      if (originalPort === undefined) delete process.env.PORT;
      else process.env.PORT = originalPort;
    }
  });
});
