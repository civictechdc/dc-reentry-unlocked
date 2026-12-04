# Proposal

## Why

One CI run of the repair branch (PR-check run 42535220837, head `e503944`,
2026-11-08) failed the desktop-chromium leg of `map-dismissal.spec.ts`'s
pin-label test twice: the first attempt on the card helper's direct
`/units` fetch (`threeDistinctPinCards` — `response.ok()` was false),
then Playwright's single retry, about 21 s later, on the boot-time
results wait (`expectResultsLoaded` timed out after 20 s with no
`.unit-list article`). The job recorded Compose state only at boot —
no restart count, no API response status — so the log does not say
what made `/units` non-OK.

No API container restart has been observed. Both failures are of the
class CI later reproduced under the API's default rate limit — direct
helper `/units` requests answering non-OK, pages whose results never
load — and the cited run predates the fix that raises the limit for
the Compose e2e matrix (`2b48ca1`, 2026-11-24): at `e503944` the
Compose API ran at the default 100 requests per minute while the BDD
and spec suites shared one boot. Under that default, head `cd38b9f`
later failed 15 tests with 13 flaky, direct helper `/units` requests
included; no run since the limit was raised has shown a direct-helper
failure. Rate-limit exhaustion is therefore the leading explanation
for the cited run; a restart under matrix load remains an unconfirmed
hypothesis.

The CI repair (`214c539`) added a bounded retry to the helper on that
restart premise. It has never been shown to ride out a restart, and it
is no substitute for an answer: the deployment lane builds on the same
image and waits on this change, so whether the API restarts under load
needs direct evidence before that work starts.

## What Changes

- Classify the cited failure by error class before reproducing
  anything else — a rate-limit rejection versus a connection-level
  failure — by capturing the API's response status and logs under
  matrix-like load
- Confirm or rule out the restart hypothesis with direct evidence
  (Compose state, restart count and OOM status, memory profile of the
  fastify dataset serving under sustained load). Fix the root cause if
  a restart is confirmed (memory ceiling, GC churn under response
  bursts, healthcheck/restart policy) or record the evidence-backed
  cause if it is not
- Add just enough observability that a future restart or rate-limit
  rejection is visible in the CI log rather than inferable from test
  failures — and a restart, an out-of-memory kill, or a rate-limit
  rejection fails the job
- Remove the helper retry: a job that fails on any API restart leaves
  no operating condition in which a retry is acceptable, and it is no
  substitute for a fixed cause (the deployment lane rejects shipping on
  retries as a stopgap)

## Capabilities

### New Capabilities

- `compose-e2e-matrix`: the Compose-booted e2e matrix as a contract —
  the job records API container restart and OOM evidence, a failed
  direct API fetch names its error class, the matrix's rate-limit
  budget holds, and the API stays up under matrix load

### Modified Capabilities

(none — no existing capability's requirements change)

## Impact

- **Code:** `apps/api` (serving/memory posture), `compose.yaml`
  (limits/healthcheck), `.github/workflows/pr.yml` and `full.yml`
  (Compose diagnostics in the e2e job), possibly the e2e helper and
  `docs/runbook.md` — no API contract changes
- **Sequencing:** lands before `deployment-internal-lane`, whose
  implementation and first deploy wait for this change and
  `static-asset-headers` (its design D19) and which inherits the
  Compose and image baseline this settles
