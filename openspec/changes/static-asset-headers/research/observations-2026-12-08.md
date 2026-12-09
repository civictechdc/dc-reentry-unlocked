# Standalone production probe: observations (2026-12-08)

Recorded from the self-booted production probe,
`PLAYWRIGHT_WORKERS=1 pnpm -C apps/web e2e:prod`, with the custom entry
(`node server.mjs`) serving the adapter-node build, and from raw header
lines captured with `curl -D -` against the same entry. The probe prints
each observation as an `OBSERVATION <json>` line and attaches it to its
test as `observations.json`.

Observations only. None of them is a status or MIME-mapping contract
(design, Open Questions).

## MIME types this build emits

| Asset | Status | `Content-Type` |
| --- | --- | --- |
| Map worker, `/_app/immutable/workers/maplibre-gl-worker.<hash>.js` | 200 | `text/javascript` |
| CSS, three files under `/_app/immutable/assets/` | 200 | `text/css` |
| Fonts | none emitted by this build | none |

The probe asserts the worker type as an accepted JavaScript MIME type. CSS
and font types are recorded only.

## Static-layer edge behavior

| Request | Observed |
| --- | --- |
| Unknown immutable URL, `/_app/immutable/no-such-file.js` | `404 Not Found`, no `Content-Type`, 9-byte body, `Cache-Control: public, max-age=0, must-revalidate`; the six hardening fields present |
| `Range: bytes=0-15` on a shell-referenced immutable asset | `206 Partial Content`, `Content-Range: bytes 0-15/522`, `Content-Length: 16` |

The unknown URL falls through the static table to the application's own
404 response, which is why its caching differs from an immutable hit.

## Wire evidence for a shell-referenced immutable asset

Request: `GET /_app/immutable/entry/start.<hash>.js` with
`Accept-Encoding: identity`; then the same with `If-None-Match`.

| Field | First response | Revalidation |
| --- | --- | --- |
| Status | `200 OK` | `304 Not Modified` |
| Body | 522 bytes | none |
| `ETag` | present | identical |
| `Vary` | `Accept-Encoding` | identical |
| `Cache-Control` | `public,max-age=31536000,immutable` | identical |
| `Content-Type` | `text/javascript` | none |
| Six hardening fields | one each | one each |
| `Content-Security-Policy` | absent | absent |

The shell (`/`) and the HTML error route keep the six fields once each
and the nonce-based policy.

## Teardown

`SIGTERM` to the entry: the process exits with code 0 and releases the
port. A keep-alive connection whose in-flight request completes after
`SIGTERM` is closed and serves nothing further.
