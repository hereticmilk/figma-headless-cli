// Name of the caller of the current daemon request (header X-Figma-Headless-Cli-Caller), for the journal of write and gate
// calls. AsyncLocalStorage keeps it per request without new function parameters.
import { AsyncLocalStorage } from "node:async_hooks";

export const CALLER_HEADER = "x-figma-headless-cli-caller";
export const WAIT_HEADER = "x-figma-headless-cli-wait";
const store = new AsyncLocalStorage<string>();

/** A safe caller name: letters, digits and . _ : @ - (1..64); else "unknown". */
export function sanitizeCaller(raw: string | string[] | undefined): string {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v !== undefined && /^[A-Za-z0-9._:@-]{1,64}$/.test(v) ? v : "unknown";
}

export function withCaller<T>(caller: string, fn: () => T): T {
  return store.run(caller, fn);
}

export function currentCaller(): string | undefined {
  return store.getStore();
}

/**
 * The state of the current daemon request. Its `gone` flag is true if the client closed the connection before the answer.
 */
const request = new AsyncLocalStorage<{ gone: boolean }>();

export function withRequest<T>(state: { gone: boolean }, fn: () => T): T {
  return request.run(state, fn);
}

/** True when the client of the current request no longer waits for the answer. */
export function clientGone(): boolean {
  return request.getStore()?.gone === true;
}
