// Typed CLI failure. The codes are the ErrorCode enum of spec/main.tsp.
export const ERROR_CODES = [
  "USAGE",
  "URL_REJECTED",
  "NOT_LOGGED_IN",
  "LOGIN_TIMEOUT",
  "BROWSER_LAUNCH_FAILED",
  "PROFILE_LOCKED",
  "NAVIGATION_FAILED",
  "EDITOR_TIMEOUT",
  "PLUGIN_API_UNAVAILABLE",
  "WRITE_REJECTED",
  "CLICK_REJECTED",
  "GATE_REJECTED",
  "NOT_IMPLEMENTED",
  "SCRIPT_ERROR",
  "READ_VIOLATION",
  "DENIED_FILE",
  "CONFIRM_REQUIRED",
  "CONFIRM_INVALID",
  "DAEMON_UNAVAILABLE",
  "NOT_FOUND",
  "UI_CHANGED",
  "BUSY",
  "VERSION_FAILED",
  "INTERNAL",
  "CONFIG_INVALID",
  "CONFIG_MISMATCH",
  "NEEDS_TOKEN",
  "NOT_SUPPORTED",
  "TOOL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class CliFailure extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CliFailure";
    this.code = code;
    this.details = details;
  }
}
