import http from "node:http";
import { closeSync, constants as fsConstants, fstatSync, openSync, writeSync } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, RequestOptions } from "node:http";
import type { APIRequestContext, APIResponse } from "@playwright/test";

/**
 * Test-only direct API fetch with failure classification, shared by every
 * e2e helper that calls the API directly. Framework-agnostic by design: no
 * runtime Playwright import (types only), no test registration — the entry
 * points below keep each call site on its own transport (Playwright request
 * context, native `fetch`, raw `node:http`) while classifying exactly once
 * at the direct-fetch boundary.
 *
 * Failure contract: a direct fetch fails on its FIRST failure and is never
 * retried here — the thrown `DirectFetchError` names what happened: the
 * HTTP status when the API answered, the connection failure when it did
 * not, or a body-transfer failure when headers arrived but the body did not
 * survive the wire. A malformed successful response is NOT a connection
 * failure — callers do their own parsing so a bad 200 body surfaces as a
 * parse error.
 *
 * Every failure line is a single sanitized sentence fit for CI logs:
 * origin + pathname only (never a query, fragment, or userinfo), request
 * ids only in their plain token form, status text only when it is
 * printable single-line ASCII, and never a raw error message, a raw header
 * map, or a response body.
 *
 * Persistence: at the single classification point each failure also (a)
 * writes one structured stderr line with a fixed `direct-fetch-failure `
 * prefix, and (b) when `COMPOSE_E2E_HELPER_FAILURES` names a file, appends
 * one JSON line to it — a single best-effort write that can never throw or
 * change the test outcome. The spool is what the job's finalize step joins
 * against the API's own request log, so a passing test retry can never
 * erase the first attempt's failure.
 */

/** How the direct fetch failed, as reported on the thrown error. */
export type DirectFetchClass = "http" | "connection" | "body-transfer";

/**
 * Rate-limit response headers reduced to validated numeric values: a value
 * is kept only when its raw header is a plain 1-9 digit integer, otherwise
 * the field stays null.
 */
export type LimiterFields = {
  limit: number | null;
  remaining: number | null;
  reset: number | null;
  retryAfter: number | null;
};

/** The spool record shape (schema 1); every field is already sanitized. */
type FailureRecord = {
  schema: 1;
  utc: string;
  label: string;
  class: DirectFetchClass;
  status: number | null;
  requestId: string | null;
  location: string;
  code: string | null;
  limiter: LimiterFields | null;
};

type FailureFields = {
  label: string;
  class: DirectFetchClass;
  status: number | undefined;
  statusText: string | undefined;
  requestId: string | undefined;
  location: string;
  code: string | undefined;
  limiter?: LimiterFields | null;
};

const SPOOL_ENV = "COMPOSE_E2E_HELPER_FAILURES";
const STDERR_FAILURE_PREFIX = "direct-fetch-failure ";
const PLAIN_INTEGER_PATTERN = /^\d{1,9}$/;
const LIMITER_KEYS = ["limit", "remaining", "reset", "retryAfter"] as const;
const LEGACY_WORKFLOW_COMMAND = "##[";
const NEUTERED_WORKFLOW_COMMAND = "#\\u005b[";
const FORGEABLE_UNICODE =
  /[\u007f\u0080-\u009f\u061c\u2028\u2029\u200b-\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060-\u2064\u2066\u2067\u2068\u2069\u{e0000}-\u{e007f}\u{feff}]/gu;

/**
 * Escapes one forgeable Unicode character as JSON escape text; a
 * supplementary code point escapes as its real surrogate pair
 * (U+E0041 -> \udb40\udc41), never a 5-hex pseudo-escape.
 */
function escapeForgeableCodePoint(ch: string): string {
  const codePoint = ch.codePointAt(0) as number;
  if (codePoint > 0xffff) {
    const high = Math.floor((codePoint - 0x10000) / 0x400) + 0xd800;
    const low = ((codePoint - 0x10000) % 0x400) + 0xdc00;
    return `\\u${high.toString(16).padStart(4, "0")}\\u${low.toString(16).padStart(4, "0")}`;
  }
  return `\\u${codePoint.toString(16).padStart(4, "0")}`;
}

/**
 * Neutralizes the legacy `##[` workflow-command marker: CI runners parse
 * `##[command]` ANYWHERE in a printed line, so a data-derived value could
 * forge a workflow command. The rewritten form is literal escape text
 * (`#\u005b[`), so the emitted line no longer holds the marker.
 */
export function neutralizeWorkflowCommands(text: string): string {
  return text.replaceAll(LEGACY_WORKFLOW_COMMAND, NEUTERED_WORKFLOW_COMMAND);
}

/** JSON-quote a value for a stderr token line; escapes forgeable Unicode. */
function quoteValue(value: string): string {
  return neutralizeWorkflowCommands(
    JSON.stringify(value).replace(FORGEABLE_UNICODE, escapeForgeableCodePoint),
  );
}

/**
 * Rate-limit headers arrive from three transports with three shapes; a
 * value counts only when the raw header itself is a plain 1-9 digit
 * integer, so anything a proxy, server or attacker shaped differently is
 * dropped rather than echoed.
 */
function numericHeader(raw: string | string[] | null | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && PLAIN_INTEGER_PATTERN.test(value)
    ? Number.parseInt(value, 10)
    : null;
}

function limiterFromHeaders(
  get: (name: string) => string | string[] | null | undefined,
): LimiterFields | null {
  const fields: LimiterFields = {
    limit: numericHeader(get("x-ratelimit-limit")),
    remaining: numericHeader(get("x-ratelimit-remaining")),
    reset: numericHeader(get("x-ratelimit-reset")),
    retryAfter: numericHeader(get("retry-after")),
  };
  return LIMITER_KEYS.some((key) => fields[key] !== null) ? fields : null;
}

/**
 * The single failure-classification point: builds the sanitized spool
 * record, writes the one stderr sentence, and appends one JSON line to the
 * job-local spool when the environment names one — best-effort on both
 * paths, so persistence can never throw or change the test outcome. Then
 * returns the classified error for the caller to throw.
 */
function classifiedFailure(fields: FailureFields): DirectFetchError {
  const record: FailureRecord = {
    schema: 1,
    utc: new Date().toISOString(),
    label: fields.label,
    class: fields.class,
    status: typeof fields.status === "number" ? fields.status : null,
    requestId: fields.requestId ?? null,
    location: fields.location,
    code: fields.code ?? null,
    limiter: fields.limiter ?? null,
  };
  const stderrLine =
    STDERR_FAILURE_PREFIX +
    [
      `schema=${quoteValue(String(record.schema))}`,
      `utc=${quoteValue(record.utc)}`,
      `label=${quoteValue(record.label)}`,
      `class=${quoteValue(record.class)}`,
      ...(record.status !== null ? [`status=${quoteValue(String(record.status))}`] : []),
      ...(record.requestId !== null ? [`requestId=${quoteValue(record.requestId)}`] : []),
      `location=${quoteValue(record.location)}`,
      ...(record.code !== null ? [`code=${quoteValue(record.code)}`] : []),
      ...limiterFieldsForStderr(record.limiter),
    ].join(" ");
  try {
    process.stderr.write(`${stderrLine}\n`);
  } catch {
    // a closed stderr must never break the fetch itself
  }
  const spoolPath = process.env[SPOOL_ENV];
  if (typeof spoolPath === "string" && spoolPath !== "") {
    try {
      // O_NOFOLLOW: a symlink planted at the spool path must never be
      // written through — the open fails and the guard swallows it.
      // O_NONBLOCK: a FIFO planted there must fail the open fast (ENXIO
      // with no reader) instead of hanging the worker on the write; a
      // regular file is unaffected. The numeric open flags are accepted at
      // runtime (they have no string flag form); the option type only
      // declares the strings.
      const fd = openSync(
        spoolPath,
        (fsConstants.O_APPEND |
          fsConstants.O_CREAT |
          fsConstants.O_WRONLY |
          fsConstants.O_NOFOLLOW |
          fsConstants.O_NONBLOCK) as unknown as string,
        0o600,
      );
      try {
        // the spool is an append-only regular file or nothing: a FIFO, a
        // device, or a directory at the path is closed and never written —
        // the writer must never feed (or block on) anything else
        if (fstatSync(fd).isFile()) {
          writeSync(fd, `${JSON.stringify(record)}\n`);
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // an unwritable spool never changes the test outcome
    }
  }
  return new DirectFetchError(fields);
}

function limiterFieldsForStderr(limiter: LimiterFields | null): string[] {
  if (!limiter) return [];
  return LIMITER_KEYS.filter((key) => limiter[key] !== null).map((key) => {
    const value = limiter[key];
    return `limiter${key.slice(0, 1).toUpperCase()}${key.slice(1)}=${quoteValue(String(value))}`;
  });
}

/** A single attempt's classified rejection, one sanitized line of message. */
export class DirectFetchError extends Error {
  readonly label: string;
  readonly class: DirectFetchClass;
  readonly status: number | undefined;
  readonly statusText: string | undefined;
  readonly requestId: string | undefined;
  readonly location: string;
  readonly code: string | undefined;

  constructor(fields: FailureFields) {
    // Sanitize before both the message and the fields are built, so the
    // published sentence and the published fields always agree: label stays
    // the call-site literal; request id and code pass through their shape
    // guards; the status text through its printable-line guard. The
    // assembled single-line message then goes through the workflow-command
    // neutralizer — even a caller-supplied label carrying `##[` can never
    // reach the job log through Playwright's failure report.
    const requestId = sanitizeRequestId(fields.requestId);
    const code =
      fields.code !== undefined && ERROR_CODE_PATTERN.test(fields.code) ? fields.code : undefined;
    super(neutralizeWorkflowCommands(messageFor({ ...fields, requestId, code })));
    this.name = "DirectFetchError";
    this.label = fields.label;
    this.class = fields.class;
    this.status = fields.status;
    // Every published field carries the sanitized value only — never a raw
    // status line a server could forge.
    this.statusText = sanitizeStatusText(fields.statusText);
    this.requestId = requestId;
    this.location = fields.location;
    this.code = code;
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,40}$/;
const PRINTABLE_ASCII_PATTERN = /^[\x20-\x7E]+$/;
const STATUS_TEXT_MAX_LENGTH = 60;

/**
 * Origin + pathname only — a credential-bearing API base must never echo
 * its query or userinfo into CI logs. An unparsable URL redacts wholly.
 */
export function sanitizeLocation(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<unparsable api url>";
  }
}

/** Request ids ride failure lines only in their plain token form. */
export function sanitizeRequestId(raw: string | string[] | null | undefined): string | undefined {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  return candidate !== undefined && candidate !== null && REQUEST_ID_PATTERN.test(candidate)
    ? candidate
    : undefined;
}

function sanitizeStatusText(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0 || trimmed.length > STATUS_TEXT_MAX_LENGTH) {
    return undefined;
  }
  // A reason phrase never carries workflow-command syntax: `::` is the
  // modern runner command prefix and `##` the legacy one — the value is
  // dropped wholly rather than printed anywhere.
  if (trimmed.includes("::") || trimmed.includes("##")) return undefined;
  // Printable ASCII is single-line by construction (newline is 0x0A).
  return PRINTABLE_ASCII_PATTERN.test(trimmed) ? trimmed : undefined;
}

/**
 * A safe cause code for a rejected request — refusal, reset, timeout, and
 * their kin. Walks the rejection itself, its cause, and any aggregate
 * candidates; anything outside the plain uppercase-code shape is dropped
 * rather than echoed.
 */
function safeErrorCode(error: unknown): string | undefined {
  const candidates: unknown[] = [error];
  if (error instanceof Error && "cause" in error) candidates.push(error.cause);
  if (error instanceof AggregateError) candidates.push(...error.errors);
  for (const candidate of candidates) {
    const code = (candidate as { code?: unknown } | null | undefined)?.code;
    if (typeof code === "string" && ERROR_CODE_PATTERN.test(code)) return code;
  }
  return undefined;
}

function messageFor(fields: FailureFields): string {
  const prefix = `${fields.label} fetch failed:`;
  if (fields.class === "connection") {
    const parts = [prefix, `connection failure at ${fields.location}`];
    if (fields.code !== undefined) parts.push(`code=${fields.code}`);
    return singleLine(parts.join(" "));
  }
  if (fields.class === "body-transfer") {
    const parts = [prefix, `body-transfer failure HTTP ${fields.status} at ${fields.location}`];
    if (fields.requestId !== undefined) parts.push(`request-id=${fields.requestId}`);
    return singleLine(parts.join(" "));
  }
  const statusText = sanitizeStatusText(fields.statusText);
  const parts = [prefix, `HTTP ${fields.status}`];
  if (statusText !== undefined) parts.push(statusText);
  parts.push(`at ${fields.location}`);
  if (fields.requestId !== undefined) parts.push(`request-id=${fields.requestId}`);
  return singleLine(parts.join(" "));
}

/** Belt and braces: every published failure line is one printable line. */
function singleLine(message: string): string {
  return message.replace(/[\r\n]+/g, " ");
}

/**
 * The Playwright request-context entry: one explicit GET with status
 * failures left unthrown (`failOnStatusCode: false`), zero network retries,
 * and no redirect following; the caller keeps the response for its own
 * parsing and explicit status work. A rejected request classifies as a
 * connection failure; a non-OK response as an HTTP failure.
 *
 * Note: Playwright resolves the `APIResponse` only after the whole body has
 * arrived, so a connection cut mid-body surfaces HERE as a code-less
 * connection failure — the public request API offers no raw-stream hook,
 * so it cannot be classified as a body-transfer failure (the raw
 * `fetchWireHead` entry exists for exactly that).
 */
export async function directApiFetch(
  context: APIRequestContext,
  url: string,
  label: string,
  headers?: Record<string, string>,
): Promise<APIResponse> {
  const location = sanitizeLocation(url);
  let response: APIResponse;
  try {
    response = await context.get(url, {
      failOnStatusCode: false,
      maxRedirects: 0,
      maxRetries: 0,
      ...(headers === undefined ? {} : { headers }),
    });
  } catch (cause) {
    throw classifiedFailure({
      label,
      class: "connection",
      status: undefined,
      statusText: undefined,
      requestId: undefined,
      location,
      code: safeErrorCode(cause),
    });
  }
  if (!response.ok()) {
    const responseHeaders = response.headers();
    throw classifiedFailure({
      label,
      class: "http",
      status: response.status(),
      statusText: response.statusText(),
      requestId: sanitizeRequestId(responseHeaders["x-request-id"]),
      location,
      code: undefined,
      limiter: limiterFromHeaders((name) => responseHeaders[name]),
    });
  }
  return response;
}

/**
 * The native-`fetch` entry (the BDD oracle keeps its transport): one
 * attempt, no retry. A rejected request classifies as a connection failure
 * with its safe cause code; a non-OK response as an HTTP failure carrying
 * the sanitized final URL. The caller parses the returned response itself.
 */
export async function nativeDirectFetch(
  fetchFn: typeof fetch,
  url: string,
  label: string,
): Promise<Response> {
  let response: Response;
  try {
    // redirect: "manual" — a 3xx must be returned unfollowed and classified
    // as an HTTP failure, never followed to another origin
    response = await fetchFn(url, { redirect: "manual" });
  } catch (cause) {
    throw classifiedFailure({
      label,
      class: "connection",
      status: undefined,
      statusText: undefined,
      requestId: undefined,
      location: sanitizeLocation(url),
      code: safeErrorCode(cause),
    });
  }
  if (!response.ok) {
    throw classifiedFailure({
      label,
      class: "http",
      status: response.status,
      statusText: response.statusText,
      requestId: sanitizeRequestId(response.headers.get("x-request-id")),
      location: sanitizeLocation(response.url === "" ? url : response.url),
      code: undefined,
      limiter: limiterFromHeaders((name) => response.headers.get(name)),
    });
  }
  return response;
}

/** The raw `node:http` wire head: status and header facts before any body work. */
export type WireHead = {
  status: number;
  requestId: string | undefined;
  /** Negotiated `content-encoding`, or undefined when the body is identity. */
  encoding: string | undefined;
  stream: IncomingMessage;
  /**
   * Rejects with a classified body-transfer failure (retaining the observed
   * status and request id) if the stream dies mid-transfer. A `catch` is
   * pre-attached so an unconsumed head can never crash the process; racing
   * consumers receive the same rejection.
   */
  transferFailure: Promise<never>;
};

/**
 * The raw `node:http` entry for wire measurements: one request, the status
 * and request id checked from the response headers BEFORE any body decode
 * (a non-OK answer rejects before the stream is handed over), request-side
 * errors classified as connection failures, and response-side errors or a
 * premature close classified as body-transfer failures instead of hanging
 * or crashing the process. `acceptEncoding` overrides any caller header so
 * the encoding negotiation stays explicit at the call site.
 *
 * The entry imposes no socket deadline of its own (unchanged from the
 * measurement code it replaced): a hanging fetch is bounded by the test
 * timeout, not by this helper.
 */
export function fetchWireHead(
  options: Omit<RequestOptions, "headers"> & { headers?: OutgoingHttpHeaders },
  acceptEncoding: string,
  label: string,
): Promise<WireHead> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error: unknown): void => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const location = sanitizeLocation(wireUrl(options));
    const request = http.request(
      { ...options, headers: { ...options.headers, "accept-encoding": acceptEncoding } },
      (response) => {
        const status = response.statusCode ?? 0;
        const requestId = sanitizeRequestId(response.headers["x-request-id"]);
        const limiter = limiterFromHeaders((name) => response.headers[name]);
        if (status < 200 || status > 299) {
          // Discard the body — the failure is already classified; a late
          // stream error on a discarded response must never crash the run.
          response.resume();
          response.on("error", () => {});
          settle(
            classifiedFailure({
              label,
              class: "http",
              status,
              statusText: response.statusMessage,
              requestId,
              location,
              code: undefined,
              limiter,
            }),
          );
          return;
        }
        let transferSettled = false;
        let streamEnded = false;
        const transferFailure = new Promise<never>((_, rejectTransfer) => {
          const fail = (error: unknown): void => {
            if (transferSettled) return;
            transferSettled = true;
            rejectTransfer(
              classifiedFailure({
                label,
                class: "body-transfer",
                status,
                statusText: undefined,
                requestId,
                location,
                code: error instanceof Error ? safeErrorCode(error) : undefined,
                limiter,
              }),
            );
          };
          response.on("error", fail);
          // Premature close: some platforms answer with an error, others
          // only close — the close-before-end guard catches both shapes.
          response.on("end", () => {
            streamEnded = true;
          });
          response.on("close", () => {
            if (!streamEnded) fail(new Error("response stream closed before the body finished"));
          });
        });
        transferFailure.catch(() => {});
        // the head is settled the moment the caller receives it: a late
        // request-side error after this point must neither persist a
        // second record nor reject (the settled guard covers both settle
        // paths)
        settled = true;
        resolve({
          status,
          requestId,
          encoding: firstHeaderValue(response.headers["content-encoding"]),
          stream: response,
          transferFailure,
        });
      },
    );
    request.on("error", (error) => {
      // the head may already be settled (classified or resolved): classifying
      // again would persist a second record for the same fetch
      if (settled) return;
      settle(
        classifiedFailure({
          label,
          class: "connection",
          status: undefined,
          statusText: undefined,
          requestId: undefined,
          location,
          code: safeErrorCode(error),
        }),
      );
    });
    request.end();
  });
}

function wireUrl(options: RequestOptions): string {
  const host = options.host ?? options.hostname ?? "localhost";
  const port = options.port === undefined ? "" : `:${options.port}`;
  return `http://${host}${port}${options.path ?? "/"}`;
}

function firstHeaderValue(raw: string | string[] | undefined): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}
