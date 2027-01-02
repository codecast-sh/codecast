// `cast pr shepherd` for a repository the GitHub App does not serve: the machine's own gh reads the pull request
// (watchedPr.ts), and codecast keeps it in its own table (docs/architecture/pull-requests.md S7). The setting that
// lets this machine poll is `cast pr shepherd polling on|off|status`.

import * as fs from "node:fs";
import * as path from "node:path";
import { apiPost, type PublishDeps } from "./castApi.js";
import { defaultConfigDir } from "./config/configDir.js";
import { readLocalConfig } from "./config/readLocalConfig.js";
import { readConfigFile, sharedConfigFile } from "./config/sharedConfig.js";
import { lookOnce, PROBLEM_TEXT, runGh, type LookDeps } from "./watchedPr.js";
import type { PrLocator } from "./prCommand.js";

const liveDeps: LookDeps = { run: runGh, now: () => Date.now() };

/** Turn this machine's pull request polling on or off (`cast pr shepherd polling`), written back as stored. */
export function setShepherdPolling(on: boolean): void {
  const file = sharedConfigFile(defaultConfigDir());
  const config = readConfigFile(file) ?? {};
  if ((config.shepherd_polling === true) === on) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...config, shepherd_polling: on }, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export const pollingOn = (): boolean => readLocalConfig()?.shepherd_polling === true;

/** `cast pr shepherd polling on|off|status`: the per-machine switch. Returns what to print. */
export function pollingCommand(what: string | undefined, fail: (message: string) => never): string {
  if (what === "on" || what === "off") {
    setShepherdPolling(what === "on");
    return what === "on"
      ? "ok polling is on: this machine's gh reads the pull requests you shepherd in repositories without the GitHub App, once a minute"
      : "ok polling is off: this machine reads nothing from GitHub for codecast";
  }
  if (what === "status" || what === undefined) return `polling is ${pollingOn() ? "on" : "off"} on this machine`;
  return fail(`Unknown setting "${what}". Use on, off, or status.`);
}

export type Shepherd = { session_short_id?: string | null; enabled?: boolean; state?: string | null; wakes?: string | null; trigger_short_id?: string | null };
export type WatchedResult = { pull_request: { repository: string; number: number; shepherd: Shepherd; title?: string; source: "gh" } | null };

const shaped = (row: any): WatchedResult => ({
  pull_request: row ? {
    repository: row.repository, number: row.number, title: row.title, source: "gh",
    shepherd: { session_short_id: row.session_short_id, enabled: row.enabled, state: row.shepherd_state, wakes: row.wakes },
  } : null,
});

/**
 * The server knows no such pull request, so try this machine's gh. `on` reads the pull request first: when gh cannot,
 * the answer says why and nothing is turned on. With polling off it says how to turn it on.
 */
export async function shepherdWithoutApp(
  deps: PublishDeps,
  args: { action: "on" | "off" | "status"; locator: PrLocator; session?: string; wakes?: "work" | "everything" },
  look: LookDeps = liveDeps,
): Promise<WatchedResult> {
  const { repository, number } = args.locator;
  if (!repository || number == null) return { pull_request: null };
  if (args.action !== "on") {
    return shaped((await apiPost(deps, "/cli/pr/watch", { action: args.action, repository, number }, { exitOnError: false })).pull_request);
  }
  if (!pollingOn()) {
    throw new Error(`${repository} has no GitHub App, so codecast cannot see ${repository}#${number} itself. To shepherd it from this machine, run \`cast pr shepherd polling on\` and then this again. Polling reads the pull request through your gh, once a minute.`);
  }
  const startedAt = look.now();
  const got = await lookOnce(repository, number, look);
  if ("problem" in got) throw new Error(`${PROBLEM_TEXT[got.problem]} (${repository}#${number}). Nothing was turned on.`);
  const answer = await apiPost(deps, "/cli/pr/watch", {
    action: "on", repository, number, session: args.session, wakes: args.wakes,
    read: got.look.read, notes: got.look.notes, read_ago_ms: Math.max(0, look.now() - startedAt),
  }, { exitOnError: false });
  return shaped(answer.pull_request);
}
