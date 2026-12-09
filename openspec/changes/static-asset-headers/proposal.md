# Proposal

## Why

Production `/_app/immutable/*` bundles are served by adapter-node's
static layer, which bypasses the SvelteKit hook chain — so the standard
hardening headers (`x-content-type-options: nosniff`,
`referrer-policy`, `x-frame-options`, `permissions-policy`,
`cross-origin-opener-policy`, `cross-origin-resource-policy`) are absent
on exactly the responses a browser executes. The residual is
long-documented (`preview-headers.spec.ts` asserts reachability-only
there, and the split headers spec asserts headers only where the hook
chain runs), and the CI repair's security review flagged the gap: a
MIME-sniffing or type-confusion vector on bundle responses would be
unmitigated. Severity is tempered by the URLs being versioned,
same-origin, and content-hashed — but "immutable" is a caching
directive, not a trust boundary.

## What Changes

- Set the hardening-header baseline at the web image's custom Node
  entry before delegating to the adapter-node handler, so every
  production response carries it. No Compose reverse proxy.
- Extend `headers.spec.ts` in the Compose matrix and
  `preview-headers.spec.ts` in `e2e:prod` to assert headers on an
  immutable asset, then retire the reachability-only caveats for
  production assets.

## Capabilities

### New Capabilities

- `web-response-headers`: Production hardening headers on static assets
  without changing asset caching or the HTML response baseline.

### Modified Capabilities

## Impact

- **Code:** `apps/web` production entry and image wiring, plus the two
  header specs; no product runtime logic. `compose.yaml` stays untouched.
- **Sequencing:** small and self-contained; pairs naturally with the
  deployment-pipeline planning (the same baseline applies wherever the
  app is fronted in production)
