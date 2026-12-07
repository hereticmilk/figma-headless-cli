// Source of the facts that the Figma REST API can give: the REST API (token FIGMA_ACCESS_TOKEN) or the page (Plugin
// API and the editor interface). the tool works
// without a token; the token is used when it is set ("auto"), and the user can select one source.
//   auto      REST when FIGMA_ACCESS_TOKEN is set, else the page.
//   token     REST only: a function that needs REST and has no token gives NEEDS_TOKEN.
//   no-token  never REST, also when a token is set: every function with a page way uses it; the others give NEEDS_TOKEN.
// Config "restMode", environment variable FIGMA_HEADLESS_CLI_REST_MODE (overrides the config; src/config.ts).
// Every reader of FIGMA_ACCESS_TOKEN goes through restToken() (test/rest.test.ts checks the sources).
import { config, type RestMode } from "./config.ts";
import { CliFailure } from "./errors.ts";

/** The REST mode of this process (config and environment). */
export function restMode(): RestMode {
  return config().restMode;
}

/**
 * The token for a REST request, or undefined when the page must be used. In mode "token" without a token: NEEDS_TOKEN
 * (`what` names the function). Pure apart from config(); tests pass env and mode.
 */
export function restToken(
  what = "this function",
  env: NodeJS.ProcessEnv = process.env,
  mode: RestMode = restMode(),
): string | undefined {
  if (mode === "no-token") return undefined;
  const t = env["FIGMA_ACCESS_TOKEN"];
  if (t !== undefined && t !== "") return t;
  if (mode === "token") throw needsToken(what, 'restMode is "token" and FIGMA_ACCESS_TOKEN is not set');
  return undefined;
}

/** NEEDS_TOKEN: the function needs the Figma REST API (no page way exists, or the mode selects REST only). */
export function needsToken(what: string, why: string): CliFailure {
  return new CliFailure(
    "NEEDS_TOKEN",
    `${what} needs the Figma REST API: ${why}. Set FIGMA_ACCESS_TOKEN (a Figma personal access token) before the daemon starts, with restMode "auto" or "token".`,
    { restMode: restMode() },
  );
}

/**
 * Where the REST data of the daemon comes from: token (FIGMA_ACCESS_TOKEN), page (no token), none (restMode token
 * without a token). session status gives it (the no-token compare
 * must know the source of each run).
 */
export function restSource(): "token" | "page" | "none" {
  try {
    return restToken("the REST source") !== undefined ? "token" : "page";
  } catch {
    return "none";
  }
}
