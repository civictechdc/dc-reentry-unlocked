# Spec Delta

## Purpose

Keep production web responses hardened without changing asset caching or the
existing HTML security baseline. The development server is out of scope.

## ADDED Requirements

### Requirement: Production static assets carry the hardening baseline

Production static-asset responses SHALL carry exactly one field per header below.

| Header | Value |
| --- | --- |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `X-Frame-Options` | `SAMEORIGIN` |
| `Permissions-Policy` | `geolocation=(), camera=(), microphone=(), payment=()` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |

#### Scenario: Serve an immutable asset referenced by the application

- **WHEN** a client requests a deployed immutable asset referenced by the production application
- **THEN** the successful asset response contains exactly one field for each of the six headers, with the listed values and no combined duplicates

#### Scenario: Revalidate an unchanged immutable asset

- **WHEN** a client revalidates an unchanged production asset with its current entity tag
- **THEN** the `304 Not Modified` response also contains the six single-valued headers with the listed values

### Requirement: Production content security policy is HTML-only

The production web server SHALL omit `Content-Security-Policy` on non-HTML
responses, including static-asset revalidation responses.

#### Scenario: Fetch and revalidate a non-HTML asset

- **WHEN** a client fetches a production script asset and revalidates the unchanged representation
- **THEN** neither the asset response nor its `304 Not Modified` response contains `Content-Security-Policy`

### Requirement: Production immutable caching remains unchanged

The production web server SHALL preserve the existing cache directives and
representation validators for immutable assets.

#### Scenario: Cache and revalidate an immutable representation

- **WHEN** a client fetches an immutable asset and repeats the request with `If-None-Match` set to the returned `ETag` for the same representation
- **THEN** the initial response is `200 OK` with `Cache-Control: public,max-age=31536000,immutable` and an `ETag`
- **AND** the conditional response is bodyless `304 Not Modified` with the same cache directives and `ETag`

### Requirement: Production HTML retains its security baseline

The production web server SHALL preserve the existing six hardening headers
and nonce-based `Content-Security-Policy` on HTML responses, each as exactly
one field without combined duplicates.

#### Scenario: Serve the application and an HTML error page

- **WHEN** clients request the production application shell and an HTML error page
- **THEN** each response retains the six listed hardening values and the existing nonce-based policy, each sent once
