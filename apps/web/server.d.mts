import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** The adapter-node `handler` export contract with the terminal fallback callback. */
export type EntryHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next: () => void,
) => void;

export interface StartServerOptions {
  /** Replaces the loaded build handler (test and diagnostic injection). */
  handler?: EntryHandler;
  host?: string;
  port?: number;
  /** Seconds before lingering connections are force-closed after shutdown. */
  shutdownTimeout?: number;
}

export interface RunningEntryServer {
  server: Server;
  /** Bounded graceful shutdown; idempotent per server. */
  shutdown: () => void;
}

export const securityHeaders: Readonly<Record<string, string>>;
export function applySecurityHeaders(response: {
  setHeader(name: string, value: string): void;
}): void;
export function resolveServerOptions(
  env?: Record<string, string | undefined>,
  overrides?: Omit<StartServerOptions, "handler">,
): {
  host: string;
  port: number;
  shutdownTimeout: number;
};
export function startServer(options?: StartServerOptions): Promise<RunningEntryServer>;
