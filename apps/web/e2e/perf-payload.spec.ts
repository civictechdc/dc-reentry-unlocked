import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { directApiFetch, fetchWireHead, type WireHead } from "./helpers/direct-fetch.ts";

/**
 * Performance envelope measurement for the units payload — measured ON THE
 * WIRE with compression active (user decision 2026-10-29) plus the
 * uncompressed body recorded as the baseline. The wire measurement rides
 * the shared direct-fetch helper's raw node:http entry (Playwright's
 * fixture auto-decodes; the helper keeps raw bytes, one-attempt semantics,
 * and classified failures). Numbers are logged and attached.
 *
 * Budget semantics: warnings above targets are logged, not failed (see
 * docs/perf-notes.md); the hard bounds catch only gross churn.
 */
const API_ORIGIN = { host: "127.0.0.1", port: 3000, path: "/units" };
const PERF_WIRE_BUDGET_PER_1000 = 500_000;

interface WireMeasurement {
  encoding: string;
  bytesOnWire: number;
  cards: number;
}

/**
 * Raw socket measurement: `accept-encoding` governs what the server sends
 * back. `bytesOnWire` counts the encoded BODY chunks only — response
 * headers (content-length framing) are excluded. The transport, the
 * no-retry contract, and failure classification live in the shared
 * direct-fetch helper; this wrapper keeps the measurement and the decoding.
 * A malformed 200 body throws as a decode/parse error, never as a
 * connection failure.
 */
async function measureWire(accept: string): Promise<WireMeasurement> {
  const head = await fetchWireHead(API_ORIGIN, accept, "wire measurement");
  const encoded = await collectEncodedBody(head);
  const decoded =
    head.encoding === "br"
      ? brotliDecompressSync(encoded)
      : head.encoding === "gzip"
        ? gunzipSync(encoded)
        : encoded;
  return {
    encoding: head.encoding ?? "none",
    bytesOnWire: encoded.length,
    cards: (JSON.parse(decoded.toString()) as { units: unknown[] }).units.length,
  };
}

/**
 * Collects the encoded body chunks exactly as the raw socket delivers them
 * (headers excluded); a mid-transfer socket death surfaces through the
 * head's transfer guard instead of hanging.
 */
function collectEncodedBody(head: WireHead): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const collected = new Promise<Buffer>((resolve) => {
    head.stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    head.stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
  return Promise.race([collected, head.transferFailure]);
}

test("units payload stays within the per-1000-units budget measured on the wire (compression active)", async ({
  request,
}) => {
  // uncompressed baseline (recorded honestly for the budget conversation)
  const uncompressed = await directApiFetch(
    request,
    "http://127.0.0.1:3000/units",
    "payload identity",
    { "accept-encoding": "identity" },
  );
  const uncompressedBytes = (await uncompressed.body()).byteLength;

  // compressed wire payload — what consumers actually pay for
  const wire = await measureWire("gzip, br");
  expect(wire.encoding).toBe("br");
  expect(wire.cards).toBeGreaterThan(1);

  const bytesPer1000 = Math.round((wire.bytesOnWire / wire.cards) * 1000);
  console.log(
    `[perf] units payload: wire ${wire.bytesOnWire} bytes (br) for ${wire.cards} cards → ${bytesPer1000} bytes per 1000 units on the wire (budget ${PERF_WIRE_BUDGET_PER_1000}); uncompressed body ${uncompressedBytes} bytes`,
  );
  await test.info().attach("perf-payload-measurement", {
    body: Buffer.from(
      `wire payload (br): ${wire.bytesOnWire} bytes\ncards: ${wire.cards}\nbytes per 1000 units on the wire: ${bytesPer1000}\nbudget: ${PERF_WIRE_BUDGET_PER_1000}\nuncompressed body: ${uncompressedBytes} bytes\n`,
    ),
    contentType: "text/plain",
  });

  // warn-gate: gross bloat trips the bound; the ~500KB/1,000 wire target warns
  if (bytesPer1000 > PERF_WIRE_BUDGET_PER_1000) {
    console.warn(
      `[perf][warn] wire payload per 1000 units ${bytesPer1000} exceeds ${PERF_WIRE_BUDGET_PER_1000}; record and revisit the budget`,
    );
  }
  expect(wire.bytesOnWire).toBeLessThan(1_000_000);
});
