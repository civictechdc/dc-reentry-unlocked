# Tasks

Complete groups in order. Run each task's checks and the project OpenSpec
validation gate before requesting block review. Stop for human review after
each group. Do not add behavior beyond the capability contract.

## 1. Production entry and standalone proof

- [ ] 1.1 Add `apps/web/server.mjs` per the design: zero new dependencies, six scalar fields before delegation, existing fallback, image bind defaults, and bounded signal drain. Add unit tests with behavioral-sentence names and Arrange-Act-Assert bodies that check exact name/value parity against the hook helper, replacement of existing values, and no CSP added by the entry. Verify with `pnpm -C apps/web test` and `pnpm lint` (no Docker).
- [ ] 1.2 Update `apps/web/e2e/preview-headers.spec.ts` to build from `apps/web` and spawn the new entry on port 4317. Keep the root and HTML error CSP assertions and assert all six single-valued hardening fields there. Replace the caveats at 118–123 and 135–136 with assertions on a shell-referenced `/_app/immutable/` asset: 200, all six exact single-valued fields, no CSP, existing immutable `Cache-Control` directives, and an `ETag`. Revalidate the same representation with `If-None-Match`; require a bodyless 304 with the same caching metadata and six fields, without CSP. Verify with `pnpm -C apps/web e2e:prod` (self-boots; no Docker).
- [ ] 1.3 Extend the existing real-browser map probe to assert an accepted JavaScript MIME type on the successful worker response while retaining map rendering and clean console checks. Use the same `pnpm -C apps/web e2e:prod` probe (no Docker) to record the actual worker, CSS, and font MIME types where emitted, the unknown immutable URL response, and valid byte-range behavior. Record observations without adding new status or MIME-mapping contracts.

**Human verification:** Review the entry's bind and bounded drain behavior for
both signals; confirm the preview process exits cleanly on teardown and the
wire evidence includes both 200 and 304. Stop before image wiring.

## 2. Image and Compose proof

- [ ] 2.1 Copy the entry into the web image beside `build/`, switch the Dockerfile CMD, and keep the unprivileged user, port, build inputs, and `compose.yaml` unchanged. Rebuild and boot via `docker compose up -d --build --wait`; verify the web service is healthy, then use the image assertion in 2.2 as the behavioral proof (Docker required).
- [ ] 2.2 Update `apps/web/e2e/headers.spec.ts` to require discovery of an immutable asset in the Compose matrix and assert the exact six single-valued headers on it, without CSP. Remove the production skip and stale caveats; keep the dev-only `/@fs/` reachability exception and the existing HTML checks. Verify with `pnpm -C apps/web e2e:ci headers.spec.ts` against the rebuilt Compose boot (Docker required), and separately `pnpm -C apps/web e2e headers.spec.ts` with ports free (self-boots; no Docker).
- [ ] 2.3 Replace the stale comment in `apps/web/src/hooks.server.ts` with the distinction between hook-applied HTML headers and production entry coverage for assets; do not change hook behavior. Update only live `docs/runbook.md` statements affected by the new image command or that conflate the standalone and Compose probes. Treat the runbook's Compose startup passage and its boot-time evidence as live statements to update, not records to preserve; leave `README.md` unchanged unless an actual statement changes. Verify with `pnpm lint` and `pnpm format:check` (no Docker); check that the documented commands match the boots exercised in this plan. Committed code, config, tests, and docs outside OpenSpec must not include internal task numbers, block numbers, decision IDs, or the change name. The orchestrator owns commits; use `feat(web): …`, `fix(web): …`, `test(web): …`, or `docs: …` as applicable.

**Human verification:** Review the immutable asset result from the rebuilt image,
the dev exception, the unchanged Compose file, and the live-versus-historical
doc changes. Stop before final gates.

## 3. Integration gates

- [ ] 3.1 Run `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm typecheck`, and `pnpm arch:check` first. Run `pnpm -C apps/web e2e` and `pnpm -C apps/web e2e:prod` separately from Compose (no Docker). Then boot the freshly built images with `docker compose up -d --build --wait` and run `pnpm -C apps/web e2e:ci` and `pnpm -C apps/web e2e:bdd:ci` (Docker required). Keep ports free for self-boot checks and set `PLAYWRIGHT_WORKERS=1` for the local root-config runs (`e2e`, `e2e:prod`); the Compose matrix config pins `workers: 2` and ignores that variable. Record gate results and leave any failed verification open.

**Human verification:** Review the combined evidence and rollback path before
accepting the handoff to the dependent deployment lane.
