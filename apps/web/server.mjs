import { once } from "node:events";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import process from "node:process";

// Literal twin of src/lib/security/headers.ts — the plain-JS entry cannot import
// that TS module from the runtime image, so a unit test enforces parity.
export const securityHeaders = Object.freeze({
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN",
  "permissions-policy": "geolocation=(), camera=(), microphone=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
});

export function applySecurityHeaders(res) {
  // setHeader replaces any earlier value, so every field stays single-valued.
  for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
}

// Adapter-style strictness: "5173abc" would silently parse to 5173, and "" or
// "-1" would turn the drain deadline into an immediate kill.
function optionInt(raw, fallback, name) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `Invalid value for environment variable ${name}: ${JSON.stringify(raw)} (should be a non-negative integer)`,
    );
  }
  return Number.parseInt(raw, 10);
}

export function resolveServerOptions(env = process.env, overrides = {}) {
  // Injected overrides bypass the ambient environment entirely.
  return {
    host: overrides.host ?? (env.HOST || "0.0.0.0"),
    port: overrides.port ?? optionInt(env.PORT, 3000, "PORT"),
    // Node timers overflow past 2^31-1 ms and fire after ~1 ms with a warning;
    // clamp to the longest whole-second drain the platform can hold.
    shutdownTimeout:
      overrides.shutdownTimeout ??
      Math.min(optionInt(env.SHUTDOWN_TIMEOUT, 30, "SHUTDOWN_TIMEOUT"), 2_147_483),
  };
}

export async function startServer({ handler, host, port, shutdownTimeout } = {}) {
  const resolved = resolveServerOptions(undefined, { host, port, shutdownTimeout });
  // build/handler.js resolves against this module, never the working directory,
  // and is loaded only now so importing the entry never loads the build.
  handler ??= (await import(new URL("./build/handler.js", import.meta.url).href)).handler;
  ({ host, port, shutdownTimeout } = resolved);

  // deadlineId doubles as the shutdown-in-progress flag: shutdown() assigns it
  // synchronously, before any later request event can run.
  let deadlineId;
  const reap = () => {
    if (deadlineId) server.closeIdleConnections();
  };
  const server = createServer((req, res) => {
    applySecurityHeaders(res);
    // Superset of the default entry's reap: after shutdown begins, a finished
    // request or a finished response must not leave the keep-alive connection
    // usable for new requests.
    req.on("close", reap);
    res.on("close", reap);
    handler(req, res, () => {
      res.statusCode = 404;
      res.end();
    });
  });

  const shutdown = () => {
    if (deadlineId) return;
    // Keep-alive sockets would otherwise hold close() open.
    server.closeIdleConnections();
    server.close((error) => {
      if (!error) clearTimeout(deadlineId);
    });
    deadlineId = setTimeout(() => server.closeAllConnections(), shutdownTimeout * 1000);
  };
  server.once("close", () => {
    process.off("SIGTERM", shutdown);
    process.off("SIGINT", shutdown);
  });

  server.listen({ host, port });
  await once(server, "listening");
  // Only a listening server may arm a shutdown.
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // TCP-only entry: the bound address always carries the actual port.
  console.log(`Listening on ${host}:${server.address()?.port}`);
  return { server, shutdown };
}

let invokedAsMain = false;
try {
  // argv[1] may be relative or symlinked; import.meta.filename is already realpath-resolved.
  invokedAsMain = realpathSync(process.argv[1] ?? "") === import.meta.filename;
} catch {
  // argv[1] is not a script path (eval, stdin, module import) — module use only.
}
// Outside the try: a failed start must reject so Node prints it and exits non-zero.
if (invokedAsMain) await startServer();
