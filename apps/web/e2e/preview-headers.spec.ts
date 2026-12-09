import { execSync, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { expect, test, type APIResponse, type Response as BrowserResponse } from "@playwright/test";

/**
 * Production-build probe (runs in its own `prod` project / `e2e:prod` script):
 * `vite build` (adapter-node output) is served by the production entry
 * (`node server.mjs`) on a scratch port — the image's CMD switch to this entry
 * is planned and not yet landed, so the image still runs the generated
 * `build/index.js`. The probe
 * asserts the HTML hardening baseline — six
 * single-valued fields, counted on the wire — with the nonce-based CSP;
 * proves the same baseline plus immutable caching and conditional
 * revalidation on a real `/_app/immutable/` asset, where CSP stays
 * HTML-only; and drives a real browser against the production map: the
 * bundled worker chunk must load as JavaScript, the canvas must paint, and
 * the console must stay clean under the hardened CSP.
 */

const APP_DIR = import.meta.dirname;
const WEB_ROOT = join(APP_DIR, "..");
const PROD_PORT = 4317;
const PROD_URL = `http://localhost:${PROD_PORT}`;

/**
 * The hardening baseline as a literal six-entry oracle: expected names and
 * values written out here, never imported from the entry, so a parity bug in
 * the entry itself fails the probe instead of being compared to itself.
 * Names are matched case-insensitively against the wire's original casing.
 */
const HARDENING_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["x-content-type-options", "nosniff"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["x-frame-options", "SAMEORIGIN"],
  ["permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()"],
  ["cross-origin-opener-policy", "same-origin"],
  ["cross-origin-resource-policy", "same-origin"],
];

/**
 * JavaScript MIME types accepted for the worker chunk, compared as the
 * essence (type and subtype, lower-cased, parameters stripped). Deliberately
 * broader than the single value this build happens to emit.
 */
const ACCEPTED_JAVASCRIPT_MIME_TYPES: ReadonlyArray<string> = [
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/node",
  "text/jscript",
  "text/livescript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/x-javascript",
];

let server: ChildProcess | null = null;
// Recorded by the exit listener; teardown's own SIGTERM must not count as an
// early death, so afterAll flips the flag before killing the child.
let earlyExit: { code: number | null; signal: string | null } | null = null;
let teardownRequested = false;

function parseCsp(policy: string): Record<string, string[]> {
  const parsed: Record<string, string[]> = {};
  for (const directive of policy.split(";")) {
    const [name, ...sources] = directive.trim().split(/\s+/);
    if (!name) continue;
    parsed[name.toLowerCase()] = sources.map((source) => source.replace(/^'|'$/g, ""));
  }
  return parsed;
}

/** Wire-faithful lookup: headersArray keeps original casing and repeats duplicate fields. */
function headerValues(response: APIResponse, name: string): string[] {
  const needle = name.toLowerCase();
  return response
    .headersArray()
    .filter((field) => field.name.toLowerCase() === needle)
    .map((field) => field.value);
}

/** Exactly one field on the wire, with the exact value — never a combined duplicate. */
function expectSingleField(response: APIResponse, name: string, value: string): void {
  expect(headerValues(response, name), `${name} must appear exactly once`).toEqual([value]);
}

function expectHardeningBaseline(response: APIResponse): void {
  for (const [name, value] of HARDENING_HEADERS) expectSingleField(response, name, value);
}

function expectNoContentSecurityPolicy(response: APIResponse): void {
  expect(headerValues(response, "content-security-policy"), "CSP is HTML-only").toEqual([]);
}

function cspOf(response: APIResponse): Record<string, string[]> {
  // comma-join mirrors Headers.get for the (single) policy field
  return parseCsp(headerValues(response, "content-security-policy").join(", "));
}

function requireAliveChild(): void {
  if (server && (server.exitCode !== null || server.signalCode !== null)) {
    throw new Error(
      `production server exited before it came up (code ${server.exitCode}, signal ${server.signalCode})`,
    );
  }
}

async function waitForServer(): Promise<void> {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    requireAliveChild();
    let up = false;
    try {
      up = (await fetch(PROD_URL)).ok;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (up) {
      // A foreign server can answer while our child dies mid-probe.
      requireAliveChild();
      return;
    }
  }
  throw new Error("production server did not come up");
}

test.beforeAll(async () => {
  execSync("pnpm build", { cwd: WEB_ROOT, stdio: "inherit" });
  server = spawn("node", [join(WEB_ROOT, "server.mjs")], {
    cwd: WEB_ROOT,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(PROD_PORT) },
    stdio: "inherit",
  });
  server.on("error", (cause) => {
    throw new Error(`production server failed to spawn: ${String(cause)}`);
  });
  server.on("exit", (code, signal) => {
    // Record only: throwing here is an unreliable failure channel outside a test.
    if (!teardownRequested) earlyExit = { code, signal };
  });
  await waitForServer();
});

test.afterAll(async () => {
  if (!server) return;
  const child = server;
  // An early death must fail the run instead of passing silently.
  if (earlyExit || child.exitCode !== null || child.signalCode !== null) {
    const recorded = earlyExit ?? { code: child.exitCode, signal: child.signalCode };
    throw new Error(
      `production server died before teardown (code ${recorded.code}, signal ${recorded.signal})`,
    );
  }
  teardownRequested = true;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let timedOutId: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timedOutId = setTimeout(() => resolve("timeout"), 2_000);
  });
  child.kill("SIGTERM");
  const outcome = await Promise.race([exited, timedOut]);
  clearTimeout(timedOutId);
  if (outcome === "timeout") {
    child.kill("SIGKILL");
    throw new Error(
      "production server did not exit within 2 s of SIGTERM and was SIGKILLed — teardown is not a clean exit",
    );
  }
  if (outcome.code !== 0 || outcome.signal !== null) {
    throw new Error(
      `production server exited uncleanly on SIGTERM (code ${outcome.code}, signal ${outcome.signal})`,
    );
  }
});

// serial: one probe against the single production server.
test.describe.configure({ mode: "serial" });

test("production build serves the app with a hardened CSP", async ({ request }) => {
  const response = await request.get(PROD_URL);
  expect(response.ok()).toBeTruthy();
  expect(
    headerValues(response, "content-security-policy"),
    "the policy is exactly one field",
  ).toHaveLength(1);

  const csp = cspOf(response);
  // default-src, script-src, worker-src and style-src are exact enumerated
  // lists (extras like blob:/https: would be drift); img-src and connect-src
  // only require their sources to be present.
  expect(csp["default-src"]).toEqual(["self"]);
  // kit's `mode: "auto"` injects a per-request nonce for the shell's inline
  // bootstrap script — the exact list is [self, one nonce source]
  expect(csp["script-src"]).toEqual(["self", expect.stringMatching(/^nonce-/)]);
  // The MapLibre worker is a same-origin bundled asset: bare 'self', no blob:.
  expect(csp["worker-src"]).toEqual(["self"]);
  expect(csp["style-src"]).toEqual(["self", "unsafe-inline"]);
  expect(csp["img-src"]).toEqual(
    expect.arrayContaining(["self", "data:", "blob:", "https://tile.openstreetmap.org"]),
  );
  expect(csp["connect-src"]).toEqual(
    expect.arrayContaining([
      "self",
      "https://tile.openstreetmap.org",
      process.env.VITE_API_URL ?? "http://localhost:3000",
    ]),
  );
  // the six-field baseline, each field exactly once on the wire
  expectHardeningBaseline(response);
});

test("the production error route carries the same headers", async ({ request }) => {
  const response = await request.get(`${PROD_URL}/no-such-route`);
  expect(response.ok()).toBeFalsy();
  expect(response.status()).toBeLessThan(500);
  expectHardeningBaseline(response);
  expect(
    headerValues(response, "content-security-policy"),
    "the policy is exactly one field",
  ).toHaveLength(1);
  const csp = cspOf(response);
  // kit's `mode: "auto"` injects a per-request nonce for the shell's inline
  // bootstrap script — the exact list is [self, one nonce source]
  expect(csp["script-src"]).toEqual(["self", expect.stringMatching(/^nonce-/)]);
});

/**
 * Immutable `/_app/…` assets are served by the adapter's static layer, which
 * runs before the SvelteKit hook chain — these requests never reach
 * hooks.server.ts, so the six baseline fields come from the production
 * entry's pre-delegation pass, and CSP stays HTML-only because the static
 * layer never applies the policy. The expected values live in this file's
 * literal header table: an independent oracle, deliberately not imported
 * from the entry.
 */
test("an immutable asset referenced by the shell carries the hardening baseline and revalidates to a bodyless 304", async ({
  request,
}) => {
  const shell = await request.get(PROD_URL);
  expect(shell.ok()).toBeTruthy();
  const html = await shell.text();
  const assetPath = html.match(/(?:src|href)="(\.?\/_app\/immutable\/[^"]+)"/)?.[1];
  expect(assetPath, "the production shell references an immutable _app asset").toBeTruthy();
  const normalized = assetPath!.startsWith("./") ? assetPath!.slice(1) : assetPath!;
  const assetUrl = `${PROD_URL}${normalized}`;

  // Precompressed variants negotiate a different ETag ("etag.br"/"etag.gz"),
  // so both requests pin Accept-Encoding: identity — the representation, and
  // therefore the validator, stays fixed across fetch and revalidation.
  const identityEncoding = { "accept-encoding": "identity" };

  const asset = await request.get(assetUrl, { headers: identityEncoding });
  expect(asset.status()).toBe(200);
  expectHardeningBaseline(asset);
  expectNoContentSecurityPolicy(asset);
  const cacheControl = headerValues(asset, "cache-control");
  expect(cacheControl).toEqual(["public,max-age=31536000,immutable"]);
  const etag = headerValues(asset, "etag");
  expect(etag, "the asset response carries an etag").toHaveLength(1);
  expect(etag[0]).not.toBe("");
  const vary = headerValues(asset, "vary");

  const revalidated = await request.get(assetUrl, {
    headers: { ...identityEncoding, "if-none-match": etag[0]! },
  });
  expect(revalidated.status()).toBe(304);
  expect(await revalidated.text(), "the 304 response carries no body").toBe("");
  expect(headerValues(revalidated, "cache-control")).toEqual(cacheControl);
  expect(headerValues(revalidated, "etag")).toEqual(etag);
  // only where the first response carried one
  if (vary.length > 0) expect(headerValues(revalidated, "vary")).toEqual(vary);
  expectHardeningBaseline(revalidated);
  expectNoContentSecurityPolicy(revalidated);

  // Observations, recorded without assertions: an unknown immutable URL and
  // a valid byte range document what the static layer does on edges this
  // suite deliberately does not contract.
  const unknownAsset = await request.get(`${PROD_URL}/_app/immutable/no-such-file.js`);
  const unknownObservation = {
    kind: "unknown-immutable-url",
    url: `${PROD_URL}/_app/immutable/no-such-file.js`,
    status: unknownAsset.status(),
    contentType: headerValues(unknownAsset, "content-type").join(", ") || "none emitted",
  };
  const ranged = await request.get(assetUrl, {
    headers: { ...identityEncoding, range: "bytes=0-15" },
  });
  const rangeObservation = {
    kind: "byte-range-request",
    url: assetUrl,
    range: "bytes=0-15",
    status: ranged.status(),
    contentRange: headerValues(ranged, "content-range").join(", ") || "none emitted",
    contentLength: headerValues(ranged, "content-length").join(", ") || "none emitted",
  };
  const observations = [unknownObservation, rangeObservation];
  for (const observation of observations) {
    console.log(`OBSERVATION ${JSON.stringify(observation)}`);
  }
  await test.info().attach("observations.json", {
    body: JSON.stringify(observations, null, 2),
    contentType: "application/json",
  });
});

/**
 * Browser-level production probe (the gap that hid the map-worker defect:
 * header-level CSP assertions alone never exercised the map). Drives a real
 * browser against the production server: the map canvas mounts, pins render
 * from the bundled worker (a 200 on `_app/immutable/workers/*`), the worker
 * chunk arrives as a JavaScript MIME type, and the page runs with zero
 * console errors under the hardened CSP.
 */
test("the production build renders the map in a real browser with no console errors", async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${error.message}`));

  const observedAssets: Array<{
    kind: "worker" | "css" | "font";
    url: string;
    status: number;
    response: BrowserResponse;
  }> = [];
  page.on("response", (response) => {
    let pathname: string;
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      // malformed URL in the event stream — skip
      return;
    }
    let kind: "worker" | "css" | "font" | null = null;
    if (pathname.includes("/_app/immutable/workers/")) kind = "worker";
    else if (pathname.startsWith("/_app/immutable/") && pathname.endsWith(".css")) kind = "css";
    else if (/\.(?:woff2?|ttf|otf|pbf)$/i.test(pathname)) kind = "font";
    if (!kind) return;
    observedAssets.push({ kind, url: response.url(), status: response.status(), response });
  });

  await page.goto(PROD_URL);
  await page.getByText("Prototype with synthetic data").waitFor({ timeout: 30_000 });
  await page.getByTestId("map-view").waitFor();

  // The bundled map worker chunk is a real same-origin asset, fetched with
  // the tightened worker-src 'self' policy.
  const workerResponses = observedAssets.filter((asset) => asset.kind === "worker");
  expect(workerResponses.length, "the map worker chunk was requested").toBeGreaterThan(0);
  expect(
    workerResponses.every((asset) => asset.status === 200),
    "the map worker chunk loads (no 404/CSP rejection)",
  ).toBe(true);
  // A 200 alone hid the original defect: the chunk must also be served as a
  // JavaScript MIME type the runtime accepts.
  for (const worker of workerResponses) {
    const contentType = await worker.response.headerValue("content-type");
    const essence = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    expect(
      ACCEPTED_JAVASCRIPT_MIME_TYPES,
      `worker response ${worker.url} must carry an accepted JavaScript MIME type`,
    ).toContain(essence);
  }

  // The GL map actually painted its canvas and the pins render for units.
  await expect(page.locator(".map-canvas canvas")).toHaveCount(1);
  await expect(page.getByTestId("map-pin-list").locator("button").first()).toBeAttached();

  // Give tile/source loading a beat to surface late errors, then assert a
  // clean console: no worker failures, no CSP rejections, no stack traces.
  await page.waitForTimeout(3_000);
  expect(consoleErrors, "the page console is clean").toEqual([]);

  // Observations, recorded without assertions: the MIME types this build
  // emits for worker, CSS and font responses — evidence for reviewers, not
  // a status or MIME-mapping contract.
  const contentTypes: Record<
    "worker" | "css" | "font",
    Array<{ url: string; status: number; contentType: string }>
  > = { worker: [], css: [], font: [] };
  for (const asset of observedAssets) {
    contentTypes[asset.kind].push({
      url: asset.url,
      status: asset.status,
      contentType: (await asset.response.headerValue("content-type")) ?? "none emitted",
    });
  }
  const observation = {
    kind: "asset-content-types",
    worker: contentTypes.worker.length > 0 ? contentTypes.worker : "none emitted",
    css: contentTypes.css.length > 0 ? contentTypes.css : "none emitted",
    font: contentTypes.font.length > 0 ? contentTypes.font : "none emitted",
  };
  console.log(`OBSERVATION ${JSON.stringify(observation)}`);
  await test.info().attach("observations.json", {
    body: JSON.stringify(observation, null, 2),
    contentType: "application/json",
  });

  await context.close();
});
