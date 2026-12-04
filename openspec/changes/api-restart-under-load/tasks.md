# Tasks

Follow the approved [design](design.md) and [capability spec](specs/compose-e2e-matrix/spec.md).
Numbered groups are sequential review blocks. Use a fresh session per
group, record evidence, run `openspec validate api-restart-under-load --strict`
and applicable repo gates (`pnpm lint`, `pnpm format:check`, `pnpm test`,
`pnpm typecheck`, `pnpm arch:check`), then stop for human review.
Implementers never commit or edit planning artifacts. The orchestrator
commits after code, security and adversarial review plus human approval;
before the first commit of any workflow or script change, those reviews
must clear the security-sensitive surface per `AGENTS.md`. Unmarked
verification is local; run commands from the worktree root unless `-C`
selects a workspace. Hosted evidence and dispatches are `Human-gated:`.
For pre-merge Full dispatches, use the pushed, reviewed implementation
branch with [`--ref`](https://cli.github.com/manual/gh_workflow_run).
For each hosted run, record run/job IDs and the actual revision from
`gh run view <run-id> --json headBranch,headSha,jobs`.

## 1. Diagnostics and stability gate

- [x] 1.1 Add the shared finalizer and Compose observation setup (D1–D3).
  Bind evidence to the job's project and API container; log the boot
  checkpoint, bounded lifecycle events, API logs and final Compose/inspect
  facts before removal, including the three required facts after a test
  failure. Preserve earlier failures and attempt cleanup before returning
  the gate exit. Verify: `pnpm test` fixtures assert evidence-before-cleanup
  and verdict/exit for clean, restart, OOM including recovery, ambiguous
  OOM, changed or missing ID, unavailable Docker, no boot attempt, prior
  test failure and a failing abnormal final state without false restart/OOM
  attribution. Log incomplete evidence without claiming stability.
- [x] 1.2 Wire `pr.yml` and `full.yml` to the shared finalizer and add
  Full's manual `finalizer-self-test` fixture path (D2, D3, D9).
  Verify: `pnpm test` checks the declared YAML wiring, not hosted exit
  propagation: both call sites select bounded step-level finalization
  after test failure and before removal and optional report upload, with
  no exit masking, failure suppression or job cancellation override.
  Assert the fixture uses the real Full step, skips Docker and siblings,
  is unreachable on PR events, and adds no PR scope, token permissions
  or dependencies. Test the log formatter with hostile strings: only
  allowlisted fields survive, escaped as data, with no workflow commands
  or raw sensitive values.
- [x] 1.3 Human-gated: On the reviewed workflow revision, dispatch
  `gh workflow run full.yml --ref <implementation-branch> -f compose-mode=finalizer-self-test`.
  Read its
  job log with `gh run view --job <id> --log` and check the hosted job
  conclusion. Pass only if fixed restart evidence and `UNSTABLE` appear,
  the job fails, and no Docker workload or sibling job runs. Exclude
  this fixture run from acceptance.
- [x] 1.4 Human-gated: Read a passing PR matrix job and a PR matrix job
  with a naturally failing test after Compose boot, using
  `gh run view --job <id> --log`. If no such failure occurs, authorize
  the orchestrator to push a reviewed, temporary test assertion failure
  on a draft PR rehearsal branch with the same workflow wiring. Do not
  fault Docker or land the fixture. Pass if both jobs log restart count,
  OOM state and final state before teardown and the failed PR job stays
  failed; the Full self-test separately proves the finalizer's nonzero
  exit can itself fail a hosted job. Review a cancelled rehearsal job
  after the boot checkpoint: pass if cancellation is not overridden and
  any emitted diagnostics are retained. Missing final evidence is allowed
  after cancellation or runner loss but never counts as acceptance.

Rollback: restore previous cleanup in both callers and revert the shared
finalizer together if wiring fails. Keep deployment blocked.

## 2. First-failure classification and budget proof

- [x] 2.1 Extract one shared test-only direct-fetch helper module with
  no Playwright test registration. Import it from the Playwright call
  sites and a Vitest suite under `apps/web/src/**/*.test.ts`. Wire the
  three map helpers and inline identity-encoding fetch; remove the card
  helper retry, wait and unsupported comment. Verify:
  `pnpm -C apps/web test` unit-tests HTTP 429, other non-OK status,
  no-response classification, request ID, single attempts and unchanged
  successful response handling.
- [x] 2.2 Apply D4 to the native-fetch filter oracle and raw HTTP
  `measureWire` through the same helper module, preserving measurement,
  encoding headers and transport. Verify: `pnpm -C apps/web test` covers
  raw request and response-stream errors, status/request ID, single attempts
  and successful byte measurement. In the same suite, add a static source
  check that verifies each of the six D4 call sites uses the shared path
  without a bypass or inner retry; do not import Playwright spec modules.
- [x] 2.3 Enforce D5 from the full API request window. Record suite UTC
  start/end or skip, workload cutoff and first-attempt helper failures;
  correlate by request ID and log bounded, sanitized evidence before
  returning the gate exit. Keep the CI budget and application default
  distinct. Verify: `pnpm test` fixtures cover clean and incomplete
  windows, server rejection with no helper error, helper-only 429,
  correlation and counts before display truncation. Each normal-budget
  rejection case must print evidence and return nonzero, even when a
  whole-test retry later passes.
- [x] 2.4 Add Full's isolated `default-budget` mode (D6, D9). Verify:
  `pnpm test` checks the fixed 100/60 s budget on one boot, spec execution
  after BDD failure only in diagnostic mode after successful boot and
  absent cancellation, production probe and sibling jobs skipped in
  diagnostic mode, unchanged normal modes, and rejection of unknown
  dispatch values. Check diagnostic reporting without budget enforcement
  or stability bypass.
- [x] 2.5 Human-gated: Dispatch once with
  `gh workflow run full.yml --ref <implementation-branch> -f compose-mode=default-budget`.
  Read the
  matrix job log with `gh run view --job <id> --log`; confirm both suites
  ran on one boot and match a direct-fetch 429 to API rejection/completion
  by request ID and the limiter signature. Distinguish other HTTP statuses
  and no-response failures; check lifecycle evidence independently. A
  match supports the historical explanation, not proof of its exact
  status. This diagnostic never counts as acceptance. If the signature
  is missing, mismatched or incomplete, record the cause as unconfirmed
  and stop for human review before widening the investigation.

Rollback: revert faulty correlation or diagnostic wiring independently
and retain lifecycle diagnostics. If first-failure behavior is reverted,
block handover until restored; retries are not an interim fix.

## 3. Stability evidence and conditional correction

- [x] 3.1 Add the bounded D7 load driver for the fixed loopback `/units`
  target; report offered, admitted and completed requests, misses, error
  classes, throughput and latency. Verify: `pnpm test` uses fixed-clock
  and request fixtures to check 1,200 slots in 120 seconds, four in
  flight, five-second deadlines through body read, no retries/catch-up
  bursts, and success only when all offered responses complete cleanly.
- [x] 3.2 Wire Full's exclusive `sustained-load` job to the unchanged
  Compose posture, shared finalizer and memory sampling (D1–D3, D5–D7,
  D9). Verify: `pnpm test` checks manual-only job selection and time
  budgets, evidence for readiness/during-load/after-drain, and pass/fail
  evaluation with missing samples, unhealthy state, restart/OOM and
  rate-limit rejection fixtures. Record image identity and tool versions;
  report sampled headroom, not a heap or capacity guarantee.
- [x] 3.3 Human-gated: Read the PR matrix job log and dispatch
  `gh workflow run full.yml --ref <implementation-branch> -f compose-mode=matrix`;
  read the Full
  matrix job log using `gh run view --job <id> --log` for each. Pass
  only if `pnpm -C apps/web e2e:bdd:ci` then
  `pnpm -C apps/web e2e:ci` both pass on one boot per job, each job
  records complete window boundaries and traffic, zero server rate-limit
  rejections and helper 429s, zero restarts and no OOM kill. Confirm
  Full's regular production probe and sibling jobs still run.
- [x] 3.4 Human-gated: Dispatch once with
  `gh workflow run full.yml --ref <implementation-branch> -f compose-mode=sustained-load` for the
  measured baseline. Read the dedicated job log via
  `gh run view --job <id> --log`. Pass only if all 1,200 body reads
  complete without missed slots, errors or deadlines; memory evidence
  covers all three phases; the API is healthy at teardown with zero
  restarts, no OOM kill and no budget rejection. Review the sampled
  headroom and trend. Neither manual experiment counts as normal matrix
  acceptance; this run is separate, required sustained-load evidence.
  If evidence is missing or outcomes mismatch, stop for human review
  before widening; local profiling requires explicit approval.
- [x] 3.5 Human-gated: Decide from the collected evidence whether to
  retain the tested posture (D8). If a restart is confirmed, approve
  only a specific, evidence-backed correction and its regression check
  before implementation in a separate reviewed slice. Pass the changed
  baseline only after the applicable repo gates and fresh normal PR/Full
  matrix and sustained evidence meet 3.3–3.4. No speculative tuning or
  helper retries.
- [x] 3.6 Human-gated: After the mode input and sustained job land on
  the default branch, and before recording the baseline, dispatch
  `gh workflow run full.yml --ref <default-branch> -f compose-mode=matrix`
  and `gh workflow run full.yml --ref <default-branch> -f compose-mode=sustained-load`
  against the same landed serving revision. Record both revisions and
  read both job logs; pass only if both meet 3.3–3.4's Full job criteria.
  Keep the passing PR matrix as separate evidence; do not replay the
  diagnostic or finalizer fixture as acceptance.

Rollback: revert a faulty probe independently or restore the prior
measured serving setting. Retain diagnostics and block handover if the
rollback invalidates acceptance.

## 4. Record and hand over

- [x] 4.1 Record the verified serving baseline in `docs/runbook.md` (D8):
  use the default-branch evidence from 3.6 and the reviewed PR matrix.
  tested commit and image identity, Node version, startup and serving
  path, CPU/memory and heap posture, init/restart/healthcheck settings,
  default vs CI-only rate budget, run IDs, outcomes, and memory/load
  evidence and limits. Verify: `pnpm lint` and `pnpm format:check`; check
  settings against `compose.yaml` and the landed Dockerfile, and
  distinguish the tested image identity from a deployment digest pin.
- [x] 4.2 Human-gated: Compare the runbook with the landed files and
  reviewed CI job logs. Pass only if the recorded posture matches
  accepted matrix and sustained evidence and this prerequisite has
  landed. Record the handover revision and whether the lane is still
  blocked. Under D19, do not authorize implementation or first deploy
  until both prerequisites, including `static-asset-headers`, have
  landed and the maintainer explicitly authorizes proceeding. Inherit
  the landed Compose and image posture, not pre-investigation settings,
  the CI-only budget or retries. If rollback, drift or missing evidence
  invalidates the baseline, withdraw readiness and keep the lane blocked
  until replacement evidence is reviewed.
