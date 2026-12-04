# Design

## Context

See [proposal](proposal.md) for motivation and the approved
[compose-e2e-matrix contract](specs/compose-e2e-matrix/spec.md) for required
behavior. The [planning evidence](research/evidence-2026-11-26.md) is the
source for current repo behavior and historical CI findings. Both workflows
run BDD then spec against one Compose boot; the full workflow also runs a
separate production-build probe before Compose. The API serves a frozen,
in-memory dataset and filters and serializes a fresh `/units` response per
request. The boot-time status table proves readiness, not stability. The
cited run's response status and lifecycle evidence are missing. Later logs
support the rate-limit hypothesis but cannot establish the historical cause.

## Goals / Non-Goals

**Goals:**

- Make stability and request-budget verdicts independently auditable from
  each Compose CI job, including when a test fails.
- Separate HTTP rejection, transport failure, and container lifecycle
  evidence. Measure the existing serving path under a fixed sustained load
  before changing it.
- Hand the deployment lane a reviewed, reproducible serving baseline.

**Non-Goals:**

- No API contract, browser runtime, dataset, limiter algorithm, or proxy
  changes. No production load testing or capacity/SLO claim.
- No new monitoring service, load-test dependency, failure retry, or
  speculative heap, healthcheck, or restart-policy tuning.

## Decisions

**D1 — CI first; keep one capability.** User decision, 2026-11-26:
`compose-e2e-matrix` is the capability. Land diagnostics in the Compose e2e
jobs first, then use real matrix runs and one bounded, manually dispatched
CI load run to settle stability for the tested conditions. Local profiling
is optional and requires human approval. CI matches the runner, stack, and
workload relevant to the failure; a local-only reproduction or a green
historical test log cannot substitute for lifecycle evidence.

**D2 — One shared pre-removal evidence and cleanup path.** Both workflows
call one repo-owned CI finalizer; the sustained job uses it too. Immediately
before Compose up, record the UTC observation start and unique job/project
identity, and start a bounded-lifetime, project-scoped Docker container
event capture on the runner. Emit a boot checkpoint to the job log as soon
as available after up: observation start, project and API container ID,
initial restart count, OOM flag and state. If up failed partway, the
finalizer discovers stopped as well as running API containers. Bind evidence
to the Compose project/service and full IDs, not a guessed service name or
whatever happens to be running.

Each BDD/spec wrapper and the sustained driver record UTC start immediately
before invoking the workload and UTC end immediately after it returns,
including nonzero exits, without changing exit status. Record skipped
suites as skipped. Store markers in a job-local record and emit them in
the job log. The workload cutoff is the UTC marker the finalizer records
and prints at entry, after the active workload exits and, on a completed
load run, its in-flight requests drain. It ends the request-log window;
the later lifecycle cutoff covers the interval up to teardown. If a
workload marker is lost on interruption, record the gap instead of
inventing a time. Collect and print:

1. `docker compose ps --all --format json` for final service/health context.
2. API-only timestamped container logs from the boot window through the end
   of the workload, including both streams. Analyze the full window before
   applying output limits (D5).
3. Targeted API inspect fields immediately before removal: ID/image ID,
   restart count, OOM flag, status/health, exit code, starting and finishing
   timestamps, and restarting state. Close the event window immediately
   before teardown and print time-ordered `oom`, `die`, `start`, `restart`
   and health transitions with IDs and exit attribution where available.
   A changed or missing ID after boot is `INCONCLUSIVE` unless a restart
   or OOM kill is also proven, in which case `UNSTABLE` takes precedence.

Start capture before boot so an OOM followed by recovery is not lost to a
final-state snapshot. Use a bounded, ID-filtered `docker events` replay
with explicit start/end times as corroboration, not as proof of no earlier
events if live capture failed: the retrospective buffer holds at most 256
events. Do not require a `restart` event to identify automatic recovery.
Compose health is context, not a restart detector. These behaviors are
documented in planning evidence, Tool behavior 2–4; see also [Docker
container logs](https://docs.docker.com/reference/cli/docker/container/logs/).

Print each available result before cleanup, even when a sibling evidence
command fails. Then attempt the existing `down -v --remove-orphans`; report
cleanup status separately. Bound command, capture and cleanup time; do not
run an unbounded log follower during finalization. On failure, finalize
before optional HTML report upload and reserve runner time for cleanup.
This preserves evidence that post-`down` capture would lose, without
duplicating policy in YAML or widening into a reusable workflow framework.

**D3 — Fail closed for stability; never hide the original failure.** User
decision, 2026-11-26: any observed restart or OOM kill fails the job; retain
the facts in the job log. A nonzero `RestartCount` or a subsequent start of
the same container is restart evidence. A true `OOMKilled` flag is kill
evidence; correlate `oom` with the process exit and timeline to identify
earlier kills. An unresolved `oom` notification alone is not proof the
main process died: record the notification and return `INCONCLUSIVE`
unless other evidence proves `UNSTABLE`.
Do not infer OOM from an exit code alone. Report `PASS`, `UNSTABLE`, or
`INCONCLUSIVE` for an attempted boot. Only complete lifecycle evidence
showing zero restarts and no OOM kill passes the stability gate. Missing
inspect/identity data, daemon loss or incomplete lifecycle observation
after attempted boot fails closed as inconclusive, not as a fabricated
restart. If Compose was never attempted, emit `NOT_ATTEMPTED`, not a
stability pass. Abnormal final state or cleanup failure remains a separate
failure, not a reclassification of restart/OOM.

Run bounded finalization under step-level `always()`; do not put
`always()` or an equivalent cancellation-defeating condition on the job
itself. After a test command fails or exits interrupted without job
cancellation, the workflow guarantees it invokes finalization before
removal; with Docker available it prints all three final facts and otherwise
prints the available evidence and fails closed. The test step remains
failed. Emit a separate verdict and return nonzero for `UNSTABLE` or
`INCONCLUSIVE` after printing evidence and attempting cleanup. After job
cancellation, timeout or runner loss, finalization is best effort: only
already-emitted evidence, including the D2 boot checkpoint if emitted, may
survive. Such a run never counts as acceptance; a cancelled GitHub
conclusion need not become failure. See [GitHub status
checks](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#always)
and [cancellation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation).
Reject warning-only gates and silencing earlier test failures to collect
logs: both can make an unproven run look acceptable.

Check both actual workflow call sites with a repo test: each must invoke
the shared finalizer, propagate its exit without shell masking, and have
no step/job [failure suppression](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepscontinue-on-error).
Corroborate on a manual Full
`finalizer-self-test` dispatch through the real matrix finalizer step: use
fixed restart evidence to produce `UNSTABLE` and require the job conclusion
to be failure, without starting Docker. Keep this fixture path unreachable
from PR events and ineligible for acceptance; do not inject a Docker fault
into a PR run.

**D4 — Classify at the direct-fetch boundary, once.** User decision,
2026-11-26: fail on the first failed direct fetch; no helper retry.
An *e2e helper* is any test-support direct API fetch in the e2e suites,
including inline test/oracle calls. The complete current set (planning
evidence, Repository facts (d)) is:

- `steps/map.steps.ts`: `unitBehindFirstCard`.
- `map-label.spec.ts`: `canvasPinToHover`.
- `map-dismissal.spec.ts`: `threeDistinctPinCards`.
- `perf-payload.spec.ts`: inline identity-encoding fetch and `measureWire`.
- `steps/filter.steps.ts`: inline BDD filter oracle.

These paths are relative to `apps/web/e2e/`. Apply the same test-only
failure contract to every call site, preserving its transport, purpose
and request headers. In Playwright, retain the HTTP response for explicit
status checks (`failOnStatusCode: false`) with zero network retries and
no redirect following. Keep the BDD oracle's native fetch and extend its
existing status message with request ID and a classified rejection path.
Keep `measureWire` on raw `node:http`: check status and request ID from
response headers before decoding, listen for request errors, and surface
body-stream failure without a hang or an uncaught error. Preserve the
original encoding negotiation and byte measurement on success.
Report non-OK as `HTTP <status> <status text> at <origin><pathname>` with
the helper label and `x-request-id` when present, following the filter
oracle's shape. When the request rejects before returning a response,
report `connection failure` with the same context and a safe cause/code
where available (e.g. refusal, reset, timeout). When headers were received
but body transfer fails, retain the observed status and ID and report a
body-transfer failure. A malformed successful response is not a
connection failure. Delete the card helper's retry loop, wait, and
unsupported restart comment. Leave suite-level Playwright retries and
standalone walkthrough readiness polling unchanged; neither is an e2e
helper retry. Keep the pattern out of product code. Reject a production
wrapper or automatic backoff: either changes scope or conceals the first
failure.
Request options and response fields are documented in Playwright 1.64.1:
[APIRequestContext](https://github.com/microsoft/playwright/blob/v1.64.1/docs/src/api/class-apirequestcontext.md)
and [APIResponse](https://github.com/microsoft/playwright/blob/v1.64.1/docs/src/api/class-apiresponse.md);
see also [Node 24 HTTP request and response events](https://nodejs.org/docs/latest-v24.x/api/http.html#httprequesturl-options-callback).

**D5 — Prove the request budget from server logs, not a green test suite.**
Keep CI's existing `API_RATE_LIMIT_MAX=100000` on both normal matrix jobs
and use it for the load probe; leave the application's 100/60 s default
unchanged. Preserve info-level Fastify request logging. For the entire
Compose boot through D2's recorded workload cutoff, count server 429
completions across all routes (including health/preflights) and inspect rejection
records. Join incoming, rejection and completion records by `reqId`; join
helper errors by `x-request-id`, using time/method/path as context, not
proof of identity. Print coverage, counts and sanitized matched records;
require successful full-window log collection, observable request
traffic in each D2 suite window on matrix acceptance runs, zero
server rate-limit rejections and zero helper 429s. Emit a structured,
sanitized helper-failure line at the point of failure, once per failed
fetch, so a passing test retry cannot erase the first attempt; preserve
the suite exit status when collecting those lines. For diagnostic 429s,
include only validated numeric limiter values if present. A missing,
unreadable or truncated source or a helper 429 with no match is not a
zero-rejection result. Count before display truncation; emit
explicit incomplete status if collection limits prevent a verdict. No
unfiltered logs, headers, bodies, environment dumps or Docker metadata
dumps. Print only allowlisted fields and bounded samples. See planning
evidence, Repository facts (a), (c), (d), and Tool behavior 5. Reject
grepping Playwright pass/fail or tailing logs as the budget proof: neither
accounts for unseen browser, health, or preflight rejections.

**User decision, 2026-11-27:** In a normal-budget
matrix or sustained run, any server rate-limit rejection or helper 429 fails
the job through D3's log-first finalizer exit path.

The default-budget diagnostic is outside the rate-limit requirement and
never counts as acceptance; still report counts and enforce stability.

**D6 — Run one default-budget diagnostic matrix before stability
experiments.** Add an explicit `default-budget` diagnostic choice in
`full.yml`. Its dispatch choices are exclusive:

| Mode | Full workflow jobs |
| --- | --- |
| `matrix` (default) | Existing matrix and production probe, plus existing audit, determinism and mutation jobs. Preserve the normal full-suite contract. |
| `default-budget` | Matrix job only, without the production probe. Isolate the diagnostic from unrelated checks. |
| `sustained-load` | Dedicated load job only. Keep the prescribed workload and telemetry isolated. |
| `finalizer-self-test` | Matrix job's fixture path only; skip production probe, Compose boot, suites and all sibling jobs. Verify failure propagation without Docker. |

PR job selection stays unchanged. For the diagnostic only, use a fresh
Compose boot at exactly 100 requests per 60 s, with the normal matrix
projects and workers. Run
BDD then spec, allowing the spec step after a BDD failure only in this mode
and only if boot succeeded and the run was not cancelled. Keep failed
steps failed; print the counts and stability verdict even when rejection
is expected. Label the run diagnostic; it can never satisfy the
normal-budget acceptance requirement. Do not loop dispatches until the
hypothesis fits. Use the same helper reports and GitHub job log as the
normal matrix.

Classify a 429 with a matching API rejection/completion and limiter
signature as rate-limit class (`rate-limited`/429 plus the configured limit,
zero remaining or `Retry-After` evidence where available). A returned
non-429 failure is a different HTTP class. A refused/reset/timed-out
request with no returned response is transport class, not by itself proof
of a restart; compare the time with API logs and Docker lifecycle
evidence. The page's missing articles alone classify neither. A diagnostic
match supports a rate-limit explanation for the historical symptom but
does not recover the old status. If the signature is not observed, record
that the historical cause remains unconfirmed; stop for human review
before widening the investigation. Reject editing the default or using a
tiny artificial limit as the primary reproduction: it would no longer
test the historical operating condition. Dispatch semantics: [GitHub
workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_dispatchinputs)
and [dispatch event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).

**D7 — Measure real response work under fixed CI bounds.** Run
`sustained-load` as a dedicated Ubuntu CI job in `full.yml` on manual
selection only. Use a fresh root Compose boot with the same image build
and runtime settings as the matrix, not a test server or a deployed host.
Use the existing runner Node runtime for a small load driver against fixed
loopback `/units`, without retry; consume each response body so the
measurement includes filtering, serialization and response transfer.
Use a fixed 120 s offer window at 10 requests/s, at most four in flight,
1,200 attempts maximum, and a 5 s deadline per request including body
read. No catch-up bursts: count blocked slots as missed. Bound the probe
and sampler to three minutes total and the job to 15 minutes, reserving
time for finalization. These are experiment parameters, not a service
SLO. Reject unbounded saturation and a health-only loop: one has no stable
comparison point, and the other does not exercise the dataset path.

Report offered/admitted/completed counts, non-OK statuses, transport
failures/timeouts, achieved throughput and latency (p50/p95/max). Sample
API container memory usage and limit at readiness, every five seconds
during load, and after drain; log the time series and baseline, sampled
peak and end usage. Record runner Engine/Compose versions and tested image
identity. `docker stats --no-stream` is a sample, not a peak counter; Linux
CLI usage subtracts cache and is not Node RSS or V8 heap
([Docker stats](https://docs.docker.com/reference/cli/docker/container/stats/)).
Require zero restarts and no OOM kill (D3), plus a completed offered
workload (1,200 completed body reads, no missed slots, deadlines or non-OK
responses), intact memory evidence across all three phases, and healthy
final API state. Apply the request-budget policy in D5. Under-delivery or missing evidence fails the
probe, not the restart hypothesis. No arbitrary memory/latency threshold:
report headroom and trend and require human review before calling the
baseline settled. If that evidence is insufficient, local process/GC
profiling remains human-gated.

**User decision, 2026-12-03:** a completed body read must be real
dataset work. The driver accepts a 200 only when the response media type
is `application/json`, the body is non-empty, and every completed body
has the same byte length as the first (the dataset is frozen). Any
mismatch fails the probe as `body-mismatch`, never as a transport
failure in the driver's verdict.

**D8 — Inherit only the verified serving posture.** Do not alter Compose
or the image to make the first measurement pass. If the evidence stays
clean, retain the tested defaults; if it confirms a restart, establish
whether the cause is a container memory kill, process crash/GC pressure,
or another lifecycle failure before making one narrow change. An
unhealthy probe is not by itself a policy restart and V8 old space is not
the container memory ceiling (planning evidence, Tool behavior 1–3).
Re-run normal matrix and sustained acceptance against the resulting
baseline if it changes. No higher ceiling, heap flag, weaker healthcheck
or disabled restart policy as an unmeasured workaround. Helper retries
are forbidden unconditionally (user decision, 2026-11-26).

**User decision, 2026-12-04:** the sustained run left the tested posture
intact — zero restarts, no OOM kill, 1,200 clean body reads and 83.5%
sampled memory headroom — so the posture is retained unchanged (512 MiB,
one CPU, the Node 22 image without a heap flag, `init: true`,
`unless-stopped`, the existing `/health` policy); no correction follows.

At closeout, record the landed commit, measured image identity and Node
version, startup/serving path, effective memory/CPU ceilings, heap
settings, init/restart/healthcheck posture, and default versus CI-only
rate-limit settings in a serving-baseline section of `docs/runbook.md`.
Include run IDs, job outcomes, memory/load summary, and what the evidence
does and does not establish. Root `compose.yaml` and the landed Dockerfile
remain authoritative for settings; the runbook records what was tested,
not a digest pin for the deployment lane. Document whether the measured
starting posture (512 MiB, one CPU, Node 22 with no explicit heap flag,
`init: true`, `unless-stopped`, existing `/health` policy) survived unchanged
or what replaced it. Never inherit the CI budget as a deployment default.
[Sibling design D19](../../deployment-internal-lane/design.md#decisions)
requires both prerequisites to land and human confirmation before lane
implementation or first deploy; it inherits the landed Compose and image
baseline and rejects retries as a stopgap. An expiring job log alone or
today's pre-investigation settings are not a handover.

**Handover check, 2026-12-04 (user verdict: PASS):** the serving-baseline
section of `docs/runbook.md` was compared with the landed `compose.yaml`,
both Dockerfiles, the API rate-limit default and the three reviewed job
logs (144805329565, 144805393704, 144792874169). The recorded posture
matches the accepted matrix and sustained evidence. Handover revision:
`4ce642d`, the reviewed head of the pull request that carries the
baseline. It lands when that pull request merges, not before. The lane
stays blocked under D19: no implementation and no first deploy until
that pull request and `static-asset-headers` have both landed and the
maintainer explicitly authorizes proceeding. Inherit the landed Compose
and image posture, not pre-investigation settings, the CI-only budget or
retries.

**D9 — Review CI execution as a security-sensitive boundary.** Keep the
existing PR event and hosted runner boundary. No elevated token scopes,
secrets, new actions/dependencies, external target, or workflow-provided
arbitrary commands, origins, budgets or durations. Map the enumerated
dispatch choice to fixed modes; reject unknown values. Treat log fields
and exceptions as untrusted data: escape them as data, never evaluate or
emit them as workflow commands; omit credentials, raw headers and response
bodies. Human review workflow conditions, timeouts, command interpolation,
redaction and teardown on failures, following the sibling D18 standard.
Reject a privileged workflow or general-purpose dispatch/load harness:
neither is needed for a local Compose probe.

### Requirement traceability

Candidate commands are for implementation verification, not for this
design-writing session. Inspect CI output with `gh run view --job <job-id>
--log`. Use fixed local fixtures in repo tests for negative branches; no
deliberate Docker fault in a regular PR run.

| Approved requirement | Decisions | Candidate verification and expected evidence |
| --- | --- | --- |
| API restart and OOM evidence | D2, D3 | `gh run view --job <job-id> --log` on passing and test-failing Compose jobs with Docker available: same three final facts before `down`. **Human:** review cancellation separately as best effort; never credit a cancelled or lost run. |
| API stability gate | D2, D3 | `pnpm test`: fixed evidence fixtures for clean, restart, OOM (including recovered state), unavailable Docker and prior test failure; assert verdict, nonzero exit and evidence-before-cleanup as applicable. Check both workflows' actual caller wiring. **Human:** `gh workflow run full.yml -f compose-mode=finalizer-self-test`; confirm `UNSTABLE` and job conclusion `failure`. |
| API stays up under matrix load | D1–D3, D7, D8 | `pnpm test`: fixed clock, request, memory and lifecycle fixtures exercise offered/admitted/completed accounting, blocked slots, concurrency cap, deadline and error handling, and D7 pass/fail evaluation (including missing samples and unhealthy final state). **Human:** inspect the PR matrix and Full normal matrix job logs for both suites on one boot, then the separate job log from `gh workflow run full.yml -f compose-mode=sustained-load` for workload coverage and memory; require zero restart/OOM evidence in all three. |
| Direct API fetch failure classification | D4, D6 | `pnpm test`: cover every direct-fetch call site with controlled HTTP 429/other non-OK and no-response failures; assert status/request ID versus connection class, including raw request and response-stream errors. **Human:** correlate diagnostic job output with server records. |
| Direct API fetch fails without retry | D4 | `pnpm test`: at every direct-fetch call site, count one direct request in each failure case; confirm no wait or inner retry remains. |
| Matrix runs within its rate-limit budget | D2, D5, D6 | `gh workflow run full.yml -f compose-mode=matrix` and PR CI. **Human:** inspect both complete request-window summaries (observation start, suite boundaries and cutoff) and first-attempt reports: zero API limiter rejections, zero helper 429s. Verify the provisional failing path with fixed rejection fixtures via `pnpm test`; the default-budget diagnostic does not count. |

## Risks / Trade-offs

- Historical evidence cannot prove the exact response → Record reproduced
  class and current stability separately; do not claim a historical verdict
  from similarity alone.
- Cancelled jobs and daemon failure can lose final evidence → Emit the
  boot checkpoint and bounded teardown logs; never count incomplete runs.
- A single inspect or a sampled memory peak can miss a transient → Keep
  lifecycle capture alongside inspect and label memory as sampled. Neither
  a healthy endpoint nor a clean short probe proves indefinite stability.
- Raising the CI budget could mask a smaller deployment budget → Test
  default-budget behavior separately and carry only default serving posture
  into deployment.

## Migration Plan

Run repo deterministic gates and strict OpenSpec validation with each
applicable block. **Human review stops after every block.**

1. **Diagnostics and stability gate:** land the shared finalizer and both
   workflow call sites first. Verify success, prior failure, and missing
   evidence; review restart/OOM fixtures, both call sites, the manual
   finalizer self-test job conclusion and cancellation behavior on CI.
   Roll back both callers and the finalizer together to the previous
   cleanup if wiring breaks. This removes acceptance evidence; keep
   deployment blocked.
2. **First-failure classification and budget proof:** land the test-only
   helper changes, full-window log analysis and diagnostic choice. Human
   dispatches one default-budget diagnostic and reviews the classification
   before further experiments. If correlation or mode wiring is faulty,
   roll back that wiring independently; retain valid lifecycle diagnostics.
   If the helper slice itself must be reverted, the prerequisite is not
   shippable until first-failure behavior is restored. No retries as a
   deployment workaround.
3. **Stability evidence and conditional correction:** land the opt-in load
   job. Human dispatches the bounded probe and reviews it alongside both
   normal matrix jobs. If a restart is confirmed, land only the proven
   correction in its own reviewed slice and rerun acceptance. Roll back a
   faulty probe independently, or revert the narrow serving change to its
   prior measured setting; preserve diagnostics and stop handover if either
   rollback invalidates acceptance.
4. **Record and hand over:** update the runbook from verified results.
   Human checks baseline and run references against the landed files and
   confirms readiness under D19. If baseline or evidence is invalidated,
   withdraw the readiness record and block the lane until replacement
   evidence is reviewed.
