// @vitest-environment node
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, test } from "vitest";
import { applySecurityHeaders as applyHookSecurityHeaders } from "./lib/security/headers";
import {
  applySecurityHeaders as applyEntrySecurityHeaders,
  resolveServerOptions,
  securityHeaders,
} from "../server.mjs";

/**
 * Unit coverage for the production entry's header baseline: the entry keeps a
 * literal copy of the hook helper's six hardening fields (the plain-JS entry
 * cannot import the TS hook module from the runtime image), sets each field
 * exactly once as a scalar, replaces anything already on the response, and
 * never touches the Content Security Policy.
 */

describe("the production entry's security header baseline", () => {
  test("carries exactly the hook helper's fields with identical values", () => {
    const hooked = new Headers();
    applyHookSecurityHeaders({ headers: hooked });
    const hookFields = new Map(hooked.entries());
    const entryFields = new Map(Object.entries(securityHeaders));

    expect(entryFields).toEqual(hookFields);
  });

  test("sets each hardening field once with a single scalar value", () => {
    const calls: Array<[string, unknown]> = [];
    const response = {
      setHeader: (name: string, value: unknown) => {
        calls.push([name, value]);
      },
    };

    applyEntrySecurityHeaders(response);

    expect(calls).toHaveLength(6);
    expect(Object.fromEntries(calls.map(([name, value]) => [name.toLowerCase(), value]))).toEqual(
      securityHeaders,
    );
    for (const [, value] of calls) expect(typeof value).toBe("string");
  });

  test("replaces values on a real server response with exactly one entry value", () => {
    const response = new ServerResponse(new IncomingMessage(new Socket()));
    response.setHeader("x-frame-options", "DENY");
    response.appendHeader("referrer-policy", "no-referrer");
    response.appendHeader("referrer-policy", "strict-origin");

    applyEntrySecurityHeaders(response);

    for (const [name, value] of Object.entries(securityHeaders)) {
      expect(response.getHeader(name)).toEqual(value);
    }
    expect(response.getHeader("x-frame-options")).toBe("SAMEORIGIN");
    expect(response.getHeader("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  test("never adds a content security policy at the entry", () => {
    const calls: Array<[string, unknown]> = [];
    const response = {
      setHeader: (name: string, value: unknown) => {
        calls.push([name, value]);
      },
    };

    applyEntrySecurityHeaders(response);

    expect(calls.some(([name]) => name.toLowerCase().includes("content-security-policy"))).toBe(
      false,
    );
  });
});

describe("the production entry's server options", () => {
  test("fall back to the image defaults when the environment is empty", () => {
    expect(resolveServerOptions({})).toEqual({ host: "0.0.0.0", port: 3000, shutdownTimeout: 30 });
  });

  test("honor host, port, and drain timeout overrides from the environment", () => {
    expect(
      resolveServerOptions({ HOST: "127.0.0.1", PORT: "5173", SHUTDOWN_TIMEOUT: "5" }),
    ).toEqual({ host: "127.0.0.1", port: 5173, shutdownTimeout: 5 });
  });

  test("a drain timeout larger than a timer can hold is capped at that limit", () => {
    expect(resolveServerOptions({ SHUTDOWN_TIMEOUT: "99999999" }).shutdownTimeout).toBe(2_147_483);
    expect(resolveServerOptions({ SHUTDOWN_TIMEOUT: "45" }).shutdownTimeout).toBe(45);
  });
});
