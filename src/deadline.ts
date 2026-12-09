// The deadline of a gate poll for the reads, clicks and page loads that it starts. pollUntil (src/gate-check.ts) sets it; the readers check it before they start. A started
// read or click ends normally: a cut could release the file queue while the browser still works.
import { AsyncLocalStorage } from "node:async_hooks";

/** The deadline of the poll that runs the current read (pollUntil sets it; src/tabs.ts evalInTab and fetchJsonWith check it). */
export const pollDeadline = new AsyncLocalStorage<{ left: () => number }>();

/**
 * Throws when the poll of the current read is over: a read of a
 * poll pass does not start after the poll deadline. A started read is not cut (it can hold the file queue).
 */
export function assertPollTime(what: string): void {
  const p = pollDeadline.getStore();
  if (p !== undefined && p.left() < 0) throw new Error(`poll deadline: ${what} not started`);
}

/** Milliseconds left in the current poll, or undefined outside a poll. */
export function pollTimeLeft(): number | undefined {
  return pollDeadline.getStore()?.left();
}

/**
 * Runs fn without the poll deadline: a recovery read whose result matters more than the bound (for example, reopening the file after a version restore). Its own timeouts still apply.
 */
export function outsidePoll<T>(fn: () => T): T {
  return pollDeadline.exit(fn);
}

/**
 * The longest wait of a library publish confirm for the end of the publish in Figma, after the click (src/ui-ops.ts
 * publishWaitTiming). The clients add it to the time limit of a publish confirm (src/client.ts callTimeoutMs).
 */
export const PUBLISH_WAIT_MS = 4 * 60 * 60_000;
