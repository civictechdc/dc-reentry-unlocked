# compose-e2e-matrix Specification

## Purpose

Makes the Compose-booted e2e matrix prove that the API stays up under its
load, and makes every API-side failure in the matrix attributable to a
named cause.

## Requirements

### Requirement: API restart and OOM evidence

Every Compose e2e job SHALL record the API container's restart count,
whether it was killed for exceeding its memory limit, and its final state
in the job log when the job ends, whether the tests passed or failed.

#### Scenario: Job ends after a passing matrix run

- **WHEN** a Compose e2e job ends after its e2e suites passed
- **THEN** the job log shows the API container's restart count, its
  out-of-memory state, and its final state

#### Scenario: Job ends after a failing test

- **WHEN** a Compose e2e job ends after a test failed
- **THEN** the job log still shows the same three facts for the API
  container

### Requirement: API stability gate

The Compose e2e job SHALL fail when its recorded evidence shows that the
API container restarted or was killed for exceeding its memory limit,
and SHALL keep that evidence in the job log.

#### Scenario: API container restarted during the job

- **WHEN** the evidence recorded at the end of a Compose e2e job shows a
  restart count above zero for the API container
- **THEN** the job fails and the restart evidence stays in the job log

#### Scenario: API container was killed for exceeding its memory limit

- **WHEN** the evidence recorded at the end of a Compose e2e job shows the
  API container was out-of-memory killed
- **THEN** the job fails and the out-of-memory evidence stays in the job
  log

#### Scenario: API container stayed up

- **WHEN** the evidence recorded at the end of a Compose e2e job shows a
  restart count of zero and no out-of-memory kill for the API container
- **THEN** the stability gate passes

### Requirement: API stays up under matrix load

The API container SHALL complete the Compose e2e matrix, and one bounded
sustained-load run in CI, without restarting and without being killed for
exceeding its memory limit.

#### Scenario: Matrix run

- **WHEN** both e2e suites run back to back against one Compose boot
- **THEN** the API container's restart count is zero and it was not
  out-of-memory killed when the job ends

#### Scenario: Sustained-load run

- **WHEN** a manually dispatched CI run applies a bounded sustained load
  to the API of a Compose boot
- **THEN** the API container's restart count is zero and it was not
  out-of-memory killed when that run ends

### Requirement: Direct API fetch failure classification

An e2e helper's direct API fetch that fails during a test SHALL report the
cause: the HTTP status when the API answered, or the connection failure
when it did not.

#### Scenario: API answered with an error status

- **WHEN** an e2e helper's direct API fetch receives a non-OK response
- **THEN** the helper's failure report names that HTTP status

#### Scenario: API could not be reached

- **WHEN** an e2e helper's direct API fetch fails without a response
- **THEN** the helper's failure report states that the connection failed

### Requirement: Direct API fetch fails without retry

An e2e helper SHALL fail on its first failed direct API fetch during a
test and SHALL not retry that fetch.

#### Scenario: First fetch fails

- **WHEN** an e2e helper's direct API fetch fails during a test
- **THEN** the helper fails after that one attempt and makes no further
  fetch for the same request

### Requirement: Matrix runs within its rate-limit budget

The full Compose e2e matrix SHALL run without any request rejected by the
API's rate limit. A deliberately reduced request budget used only for
diagnosis is outside this requirement.

#### Scenario: Both suites against one boot

- **WHEN** both e2e suites run back to back against one Compose boot with
  the request budget the job supplies
- **THEN** the API's request log for the run holds no rate-limit
  rejection and no e2e helper reports HTTP 429

#### Scenario: Rejection observed in a normal-budget run

- **WHEN** the evidence recorded at the end of a Compose e2e job shows a
  request rejected by the API's rate limit
- **THEN** the job fails and the rejection evidence stays in the job log
