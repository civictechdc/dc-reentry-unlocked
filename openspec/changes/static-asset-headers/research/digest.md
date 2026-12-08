# Research digest — static-asset-headers (planning input, 2026-12-07)

Planning input for this change, captured 2026-12-07. Evidence status is
tagged per claim: **[V]** verified from source by ≥1 independent pass,
**[L]** likely / cited but not independently re-verified, **[U]** unverified.

## 1. User decisions — BINDING

- U1. Continue the existing change `openspec/changes/static-asset-headers/`
  (created 2026-11-08). Write a delta spec (`skip_specs` removed from
  `.openspec.yaml` on 2026-12-06).
- U2. Mechanism = **C: custom Node entry script in the web image** that creates
  the HTTP server, sets the hardening headers on every response, then
  delegates to adapter-node's documented `handler` export. NO reverse proxy,
  no sidecar, no change to `compose.yaml`.
- U3. Static-asset responses carry **all six** hook-baseline headers with the
  same values as the hook. `Content-Security-Policy` stays HTML-only (hook).
- U4. Caching is untouched (adapter already sets immutable `Cache-Control` +
  ETag).
- U5. Proposal may be corrected where it is factually stale (see §5).

## 2. Repo facts (paths relative to worktree root)

Header baseline **[V]**
- `apps/web/src/lib/security/headers.ts:7–16` — `applySecurityHeaders` sets:
  `x-content-type-options: nosniff` ·
  `referrer-policy: strict-origin-when-cross-origin` ·
  `x-frame-options: SAMEORIGIN` ·
  `permissions-policy: geolocation=(), camera=(), microphone=(), payment=()` ·
  `cross-origin-opener-policy: same-origin` ·
  `cross-origin-resource-policy: same-origin`.
- `apps/web/src/hooks.server.ts:17–25,39` — `sequence(securityHeadersHandle,
  paraglideHandle)` applied after `resolve(event)`, no status/content-type
  filter. Stale contract comment at `hooks.server.ts:17–20` (says headers do
  not reach the static layer). `apps/web/src/routes/+layout.ts:1–4` (`ssr =
  false` → SPA). CSP is separate, nonce-based (`apps/web/vite.config.ts:38–49`).

Serving / image / compose **[V]**
- No `svelte.config.js`. `apps/web/vite.config.ts:14–25` — `adapter()` with no
  options. Installed adapter-node **6.0.1**, Kit **3.1.1**
  (`apps/web/package.json:41–42`, `pnpm-lock.yaml:293–298`).
- `apps/web/Dockerfile:22–44` — builds with `VITE_API_URL`; `CMD
  ["node","build/index.js"]`; runs as user `node`; `PORT=5173`.
- `compose.yaml:10–11,49–79` — builds `apps/web/Dockerfile`, image
  `dc-reentry-unlocked/web`, publishes `127.0.0.1:5173:5173`, waits for healthy
  API, healthcheck probes `/` on web directly. No proxy service, no web runtime
  env overrides, no `stop_grace_period`/`stop_signal` (Docker default SIGTERM,
  10 s grace).
- Browser calls the API cross-origin, directly:
  `apps/web/src/lib/api/client.ts:12` — `API_BASE_URL =
  import.meta.env.VITE_API_URL ?? "http://localhost:3000"`.

Header specs **[V]**
- `apps/web/e2e/preview-headers.spec.ts` — Playwright project `prod`. Boot at
  `:12–14,40–56`: builds and starts the Node server itself on `localhost:4317`.
  Asserts nonce CSP + four headers on `/`, nonce + three on an error route.
  First shell `src`/`href` under `/_app/` only needs `200` (not narrowed to
  `/immutable/`). A browser probe watches `/_app/immutable/workers/`, checks
  200s, map rendering, clean console. Caveats to retire: `:118–123`
  ("HTML-delivery contract, not an asset-header contract") and `:135–136`
  ("not to the static layer (residual)").
- `apps/web/e2e/headers.spec.ts:4–11,20–70` — Compose matrix. Asserts four
  header values on `/` and `/no-such-route`; discovers an asset via non-favicon
  root `src`/`href` or an inline import; **skips header assertions for `/@fs/`
  and `/_app/immutable/` (`:62–70`)**. Caveats at `:4–11` ("documented
  residual", "headers are asserted wherever the hook chain runs") — retire the
  production parts, keep the dev-server exception.
- `apps/web/e2e/headers-prod-csp.spec.ts:27–54` — Compose matrix; CSP on `/`
  and `/no-such-route` only (no baseline, no assets).
- Selection: `apps/web/playwright.config.ts:21–72` — `desktop-chrome` excludes
  both prod-only specs; `prod` matches `preview-headers.spec.ts` alone; both
  projects inherit API `pnpm -C apps/api dev`, web `pnpm dev`, baseURL
  `http://localhost:5173`; `prod` additionally builds + starts Node on
  `localhost:4317`. `apps/web/playwright.ci.config.ts:40–110` — Chromium /
  Firefox / WebKit / mobile Chromium, `webServer` disabled, includes both
  Compose header specs, excludes preview + dev CSP.
- Scripts (`apps/web/package.json:11–23`): `build` = `vite build`; `preview` =
  `vite preview`; `e2e` = `playwright test --project=desktop-chrome`;
  `e2e:prod` = `playwright test --project=prod`; `e2e:ci` = `playwright test
  --config=playwright.ci.config.ts`; `e2e:bdd:ci`.
- CI **[V]**: PR gate `.github/workflows/pr.yml:145–219` runs the Compose e2e
  matrix (`scripts/compose-e2e-finalizer.mjs up`, then `bdd` and `spec`
  workloads). `e2e:prod` runs only in the manual-dispatch
  `.github/workflows/full.yml:92`.

Docs **[L]**
- `docs/runbook.md:128–171` (two loopback services, shell-only smoke;
  `:145–149` blurs the standalone probe with Compose); `:190–195,229–236`
  records a historical tested baseline. `docs/architecture.md:23–24,37–39,
  55–60` shows direct adapter-node serving. `README.md:59–67,74–76` describes
  the Compose boot and the production probe. Mechanism C changes no topology,
  so only statements about the boot command may need updating.

Dependent change — `openspec/changes/deployment-internal-lane/design.md` **[V]**
(read verbatim)
- **D1** (`:33–56`): "Keep root `compose.yaml` byte-identical to the landed
  prerequisite baseline."
- **D2** (`:55+`): "Caddy is a host service … It can reach `127.0.0.1:3000`
  and `127.0.0.1:5173` without an additional bridge hop. Reject a sidecar".
- **D3** (`:72–85`): authenticate before forwarding; strict header order;
  removes upstream `X-Robots-Tag` copies to avoid duplicates.
- **D19** (`:763–768`): "Implementation and first deploy wait for
  `static-asset-headers` and `api-restart-under-load` to land. Inherit the
  landed Compose and image baseline … Leave a web-handler config seam for
  inherited static asset headers if that prerequisite picks the proxy; do not
  choose its mechanism here or let it alter the top-level auth/header order.
  Reject shipping first with retries or missing asset headers as a stopgap."
- Consequence for C: headers are inherited from the image; `compose.yaml`
  untouched (D1 holds); no seam needed. Design must state this handoff.

## 3. Library facts — adapter-node 6.0.1 / Kit 3.1.1

- Options are only `out`, `precompress`, `envPrefix`
  (`apps/web/node_modules/@sveltejs/adapter-node/index.d.ts:4–34`;
  `index.js:11–13`). **No `setHeaders`** on any track: npm `latest` 6.0.6 and
  `next` 6.0.0-next.15 expose the same three. **[V]**
- Upstream: draft PR sveltejs/kit#13477 (open since 2025-02-18) would add
  middleware before static serving — not shipped. **[V]**
- Build output: `build/index.js` (default entry) and `build/handler.js` =
  `export * from './server/handler.js'` (adapter `index.js:79`). **[V]**
- `src/handler.js:190` — `export const handler = (req, res, next) => serve(req,
  res, () => ssr(req, res, next));` → Connect-style middleware `(req, res,
  next)`. Static hits are served directly; only a miss calls `next()`
  (`src/static.js:175–176`). **[V]**
- Static sender builds `{ etag }`, adds `vary` + `cache-control`, then
  `writeHead(304, headers)` or adds representation/range headers and
  `writeHead(status, headers)` (`src/static.js:188–249`). No `setHeader` calls
  in the static sender. Own static server (not sirv). MIME from a build-time
  extension table (`src/static.js:107–114,209–212`). Static GET/HEAD only. **[V]**
- Cache: `/_app/immutable/*` → `Cache-Control: public,max-age=31536000,immutable`
  (`src/static.js:142–146`); `static/` files and prerendered pages get no
  adapter-generated `Cache-Control`; content-hash ETags on all. **[V]**
- Node.js: headers passed to `writeHead(status, headers)` are merged with
  values set earlier via `setHeader()`; `writeHead()` values win on collision;
  headers set only via `setHeader()` remain. **[V]** → pre-setting the six
  hardening headers via `setHeader` survives every adapter response (no name
  collision with `etag` / `vary` / `cache-control` / `content-type`).
- Default entry template `src/index.js` (125 lines) **[V]**:
  `:10` `host = env('HOST', '0.0.0.0')`; `:11` `port = env('PORT', !path &&
  '3000')`; `:9` `SOCKET_PATH`; `:13` `SHUTDOWN_TIMEOUT` default 30;
  `:14` `IDLE_TIMEOUT` default 0; `:15–16` `LISTEN_PID`/`LISTEN_FDS`;
  `:39–48` keep-alive + headers timeouts; `:77` listen on fd (systemd socket
  activation); `:91` `httpServer.listen({ path, host, port })`;
  `:96–123` graceful shutdown on `SIGTERM`/`SIGINT` (`closeIdleConnections()`;
  after `shutdown_timeout` → `closeAllConnections()`).
- Official docs, adapter-node → "Custom server" (verbatim) **[V]**:
  "you can import the `handler.js` file, which exports a handler suitable for
  use with Express, Connect or Polka (or even just the built-in
  `http.createServer`) and set up your own server" … "only the environment
  variables read by the handler itself take effect: `PROTOCOL_HEADER`,
  `HOST_HEADER`, `PORT_HEADER`, `ADDRESS_HEADER`, `XFF_DEPTH`, and
  `BODY_SIZE_LIMIT`. The server-lifecycle variables (`PORT`, `HOST`,
  `SOCKET_PATH`, `SHUTDOWN_TIMEOUT`, `IDLE_TIMEOUT`, `KEEP_ALIVE_TIMEOUT`,
  `HEADERS_TIMEOUT`, `LISTEN_PID`, `LISTEN_FDS`) are only honored by the
  default `node build` server. Implement them yourself in a custom server if
  you need the same behavior."
- `handle` hook does not run for static assets (Kit docs; adapter source). **[V]**

Browser semantics on non-HTML responses **[V unless noted]**
- `nosniff` (Fetch): blocks script-like destinations with missing / non-JS
  MIME and style destinations with missing / non-`text/css` MIME. JS modules
  and worker entry scripts already require a JS MIME type without it. All
  three engines reject an explicit wrong CSS type (e.g. `text/plain`) in
  standards mode even without `nosniff`.
- `Referrer-Policy` on a CSS / module response governs that resource's own
  `url()` / import fetches; `strict-origin-when-cross-origin` is the browser
  default → no observable change. **[V CSS / L modules]**
- `Content-Security-Policy` on subresource responses is inert for ordinary
  loads, BUT a worker's entry-script response can establish the worker's CSP,
  and document responses (SVG navigated to) can too → keep CSP off asset
  responses (binding, U3).
- `X-Frame-Options` is checked on navigation responses to be rendered in a
  child navigable; `Permissions-Policy` is document-scoped; COOP applies to
  top-level documents → no effect on ordinary subresource loads.
- `Cross-Origin-Resource-Policy` applies to `no-cors` requests; same-origin
  loads allowed. **Two or more CORP header values on one response have the
  same effect as an invalid combined value (allowed)** → every header must be
  single-valued: `setHeader`, never `appendHeader`.
- Cost: six headers ≈ 270 bytes per HTTP/1.1 response before H2/H3
  compression; no effect on freshness. **[V]**

## 4. Project rules the artifacts must respect (repo `AGENTS.md`)

- Spec-first; minimal scoped changes; no drive-by refactors.
- Test style: behavioral-sentence test names; Arrange-Act-Assert; Gherkin
  keywords only in the e2e layer; no `Given/When/Then` ceremony in unit tests.
- Deterministic commands first. Gates: `pnpm lint`, `pnpm format:check`,
  `pnpm test`, `pnpm typecheck`, `pnpm arch:check`; e2e: `pnpm -C apps/web
  e2e:prod` (self-boots), `pnpm -C apps/web e2e:ci` (needs a running Compose
  boot: `docker compose up -d --wait`).
- Committed code/config/docs must not contain OpenSpec-internal tracking
  references (task numbers, block numbers, decision IDs, or a change name that
  is not also a capability name). Task text must tell implementers so.
- Conventional Commits, `type(scope): subject`, scope = workspace
  (`web`, `api`, `shared`, `datagen`).
- Docs to update only if a documented command or statement changes
  (`docs/runbook.md`, `README.md`).

## 5. Known stale points in `proposal.md` (correct minimally)

1. Lists four headers; the hook baseline is six.
2. Names candidate "adapter-node static `setHeaders`" — does not exist; replace
   with the decided mechanism (U2) and note the rejected proxy.
3. Names "the compose-matrix `headers-prod-csp` spec" as the asset-coverage
   spec; the asset caveat actually lives in `apps/web/e2e/headers.spec.ts`
   (and `preview-headers.spec.ts`).
4. Capabilities says "(none … `skip_specs` until planned)" — now a new
   capability with a delta spec.
5. Impact should say `compose.yaml` is untouched.

## 6. Still unverified — design must list as implementation-time checks

- Exact MIME the build-time table yields for the map worker script, CSS, and
  fonts in this build (**[U]**).
- Exact behavior for an unknown `/_app/immutable/...` path (static miss →
  `next()` → SSR/SPA fallback) and whether a range request produces `206`
  (**[U]**).
- Whether the preview spec's self-boot (`preview-headers.spec.ts:40–56`) runs
  `node build/index.js` verbatim or via an npm script (**[U]** — read it).
- Whether `README.md` / `docs/runbook.md` state the web image's start command
  (**[U]** — read before deciding doc tasks).
