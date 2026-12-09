# Design

## Context

See [proposal.md – Why](proposal.md#why). The pinned adapter-node 6.0.1
serves static hits before SvelteKit hooks; the image currently starts
the generated entry (`apps/web/Dockerfile:35–44`). See the
[behavior contract](specs/web-response-headers/spec.md) for the wire requirements.

## Goals / Non-Goals

**Goals:** One plain JavaScript entry of roughly 100 lines, about 75 of them
code (revised 2026-12-08 after implementation review; the original 25–40
estimate predates the keep-alive reap, strict environment parsing, and loud
startup failures the reviews required), zero new dependencies, and one production
serving path shared by the image and standalone browser probe.

**Non-Goals:** A general replacement for the adapter CLI, changes to response
routing, caching, MIME selection, or CSP generation, and any change to the dev
server, API, or Compose topology.

## Decisions

1. **Apply headers before calling the adapter handler.** Use the built-in
   `http.createServer` and adapter-node's documented `handler` export from
   `build/handler.js`. Set the baseline with `setHeader` on each request,
   then delegate without branching on URL or status. Preserve the default
   entry's terminal 404 callback. Per research digest §3 and the
   [Node 22 HTTP docs](https://nodejs.org/docs/latest-v22.x/api/http.html#responsewriteheadstatuscode-statusmessage-headers),
   `writeHead` merges headers already set; its own values win collisions.
   The pinned static sender's `writeHead` headers cover cache, validators,
   and representation metadata, not the six hardening names
   (`src/static.js:188–249`), so the pre-set values survive, including on
   304. The [adapter's custom-server docs](https://svelte.dev/docs/kit/adapter-node#Custom-server)
   describe this entry point.

   Rejected: adapter `setHeaders` does not exist (digest §3); a Compose reverse
   proxy would not cover standalone/direct serving, would duplicate policy,
   and conflicts with deployment lane D2/D19; the upstream
   [draft PR](https://github.com/sveltejs/kit/pull/13477) is not shipped in
   the pinned adapter; inlining bundles sacrifices independent caching; a CDN
   asset origin adds infrastructure and another serving boundary; Express plus
   Helmet adds dependencies and defaults that can diverge; preload
   monkey-patching couples to runtime internals.

2. **Set exactly the six hardening fields from the contract, once each.**
   Use scalar values and replacement, never append. The HTML hook still
   produces the same six values; when the adapter writes those fields they
   replace, not augment, the pre-set values. Duplicate CORP values can defeat
   the policy (digest §3). Do not add CSP at the entry or move its existing
   HTML policy and nonce generation into the entry. Reject an asset-only path
   filter (it can miss served files or fallback paths) and blanket CSP
   injection (worker entry responses can adopt their own policy). Leave cache,
   validators, status, and content type to the adapter.

3. **Keep two literal definitions, enforced by a parity test.** The entry
   ships as plain JavaScript and cannot import the TypeScript hook module
   from the runtime image. Keep a literal table in the entry; make its header
   application importable without loading the build or starting a listener,
   and compare the exact six names and values against the real hook helper
   in a unit test. This is tested duplication, not one runtime source of
   truth. Reject a generated table, a shared-module migration, or a TypeScript
   loader for this small change.

4. **Preserve lifecycle behavior needed by this image only.** Bind to `HOST`
   (default `0.0.0.0`) and honor `PORT` (default 3000 when unset; the image
   still sets 5173). On `SIGTERM` or `SIGINT`, stop accepting connections,
   drain in-flight HTTP requests, and force-close remaining connections after
   `SHUTDOWN_TIMEOUT` seconds (default 30). Make shutdown idempotent and cancel
   the deadline on completion. The custom entry owns this behavior; the
   adapter docs state the handler does not read lifecycle options. Drop unused
   Unix socket and systemd socket activation, socket idle behavior, and
   adapter-specific timeout overrides other than `SHUTDOWN_TIMEOUT`. Reject
   both copying the whole default launcher and exiting immediately on signals.

5. **Use a single entry in the image and preview.** Keep
   `apps/web/server.mjs` next to the default build directory so it can resolve
   `./build/handler.js`. Copy that entry from the build stage to `/app/server.mjs`
   beside `/app/build` in the runtime image; set the exec-form CMD to
   `node server.mjs`. Keep the unprivileged user, port, and build inputs.
   In `preview-headers.spec.ts`, build from the web workspace root and spawn
   the same entry directly on the existing probe port (4317). Reject editing
   generated output or keeping a distinct launcher in the tests: either can
   hide a broken image startup.

6. **Test parity, wire behavior, and the shipped image separately.** The unit
   test checks exact header parity and replacement without a build. The
   self-booted production probe checks the shell and HTML error baseline and
   CSP, then an actual immutable asset's status, hardening fields, lack of
   CSP, caching, and conditional 304. Count field occurrences case-insensitively
   and compare values exactly using the
   [response header array](https://playwright.dev/docs/api/class-apiresponse#api-response-headers-array),
   not only a merged map. Keep representation selection fixed for the
   conditional request. Extend the existing real-browser map worker probe
   to check a JavaScript MIME type as well as successful rendering. Run the
   Compose matrix against a freshly built image and keep the dev-only asset
   exception in the shared suite. A unit-only check misses adapter precedence;
   a standalone-only check misses image packaging and CMD.

7. **Hand off the landed image to `deployment-internal-lane`.** Keep
   `compose.yaml` byte-identical (lane D1); the host proxy remains external
   (D2) and inherits the headers from the image (D19), with no web-handler
   configuration seam. Reject setting the six fields again at the proxy or
   changing its auth/header ordering to implement this prerequisite.

## Risks / Trade-offs

- Adapter bumps can change options, static headers, or forwarding behavior →
  recheck the custom-server contract and rerun both production suites on bumps.
- `nosniff` fails closed on a wrong MIME type → assert JavaScript MIME on the
  real worker response in the existing map probe; confirm actual CSS and font
  types from the built output.
- Custom entry lifecycle can drift → observe the preview child's termination
  and have a human review bind and drain behavior against the pinned entry.
  The app drain timeout does not extend the shorter container stop grace;
  Compose stays unchanged.
- Startup regression → revert the web image CMD to `node build/index.js`
  and rebuild/redeploy; this restores the old behavior, including the asset
  header gap. Do not advance the dependent lane on that fallback.

## Migration Plan

Build and verify the standalone entry, then rebuild the web image and verify
its unchanged Compose boot and production header matrix. No data or
configuration migration. Roll back by reverting the CMD as above.

## Open Questions

Implementation-time checks, not design choices:

- Record the actual MIME emitted by this build for the map worker, CSS, and
  fonts; do not hardcode guessed MIME strings or change the adapter's table.
- Observe the status and content type for an unknown immutable URL and whether
  a valid byte-range request returns 206. Preserve observed routing and range
  semantics; these observations are not new status contracts.
- Preview boot source check resolved: `preview-headers.spec.ts:12,40–45`
  runs `pnpm build` with `cwd: APP_DIR` and directly spawns `node` with the
  generated `build/index.js` path (no package start script, no spawn `cwd`,
  `PORT=4317`). Implementation check: the entry must not depend on the
  process working directory — `./build/handler.js` resolves relative to the
  entry module — and the spawn should set `cwd` to the web workspace root.
- Documentation source check resolved: `README.md:59–63` gives no image
  start command (only `docker compose up -d`). `docs/runbook.md:229–236`
  documents the Compose startup path (`node build/index.js`) with measured
  boot times and does not mark that evidence as dated; `:145–149` conflates
  the self-booted probe with image-matrix verification. Both passages are
  live statements to update, not records to preserve: change the stated
  start command, and keep measured boot times only alongside the command
  they measured, or drop them.
