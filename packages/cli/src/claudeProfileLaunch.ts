// Launching Claude Code under a machine-local provider profile.
//
// The server knows a profile by id only. This turns the id into the profile's
// config dir on this machine at every launch, so a session whose profile moved
// or went away fails instead of running on the default account. Claude Code
// reads the profile's own settings env from that dir: the endpoint, credentials
// and model mapping are never read or forwarded here. The dir stays local. It is
// written to a 0600 file the launch sources, so it is on no command line, in no
// log or error, and in nothing sent to the server.

import * as fs from "fs";
import * as path from "path";
import { isClaudeProviderModelId, isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import { atomicWriteFile } from "./atomicWrite.js";
import { FLEET_GATE_ACCOUNT } from "./ccAccounts.js";
import { claudeProjectsDirs } from "./claudeConfigDirs.js";
import { collectClaudeProviderProfileDirs } from "./claudeProfileInventory.js";
import { defaultConfigDir } from "./config/configDir.js";
import { messagingOnly } from "./fastPath.js";
import { STORE_OUTRANKING_ENV } from "./processEnv.js";
import { claudeModelSwitchFromFile } from "./resumeCommand.js";
import { watchNewClaudeConfigDirs } from "./sessionWatcher.js";
import { UndeliverableMessageError } from "./terminalHold.js";

/** A session's profile: its id, and the profile model picked at create. */
export type ClaudeProfileChoice = { id: string; model?: string };

export type ClaudeProfileLaunch = ClaudeProfileChoice & {
  /** `<config dir>/projects`: where this session's transcripts live. */
  projectsDir: string;
  /** Put directly in front of the claude command. It ends in `&&`, so a
   *  launch that cannot set the config dir starts nothing. */
  prefix: string;
  /** What the OAuth refresh gate records: the pane holds no Claude account's
   *  grant, the same as one on the fleet store. */
  account: string;
};

/** The conversation row fields a profile is read from. */
export type ClaudeProfileRow = { claude_profile?: string | null; claude_profile_model?: string | null };

/** The server calls this needs, as SyncService has them. `strict` makes a read
 *  that failed throw, instead of answering null as a conversation without a row. */
export type ClaudeProfileServer = {
  getProjectInfo?: (conversationId: string, opts?: { strict?: boolean }) => Promise<ClaudeProfileRow | null>;
  setSessionError?: (conversationId: string, error?: string) => Promise<void>;
} | null | undefined;

/** The message names the id and nothing about the machine. Terminal for a
 *  message being delivered: a retry finds the same missing profile. */
export class ClaudeProfileUnavailableError extends UndeliverableMessageError {
  constructor(profileId: string) {
    const named = isClaudeProviderProfileId(profileId) ? ` "${profileId}"` : "";
    super(`Claude provider profile${named} is not on this machine. Restore it, or start a new session.`);
    this.name = "ClaudeProfileUnavailableError";
  }
}

/** The server could not say whether the conversation has a profile, and this
 *  machine has no record of it. Not terminal: the message stays queued and the
 *  delivery is tried again, so the session never runs on the default account. */
export class ClaudeProfileLookupError extends Error {
  constructor() {
    super("Could not read the session's Claude provider profile from the server. Retrying.");
    this.name = "ClaudeProfileLookupError";
  }
}

// The config dir outranks none of these: an inherited Claude login or key would
// be sent to the profile's endpoint, and CODECAST_CC_ACCOUNT would report the
// session under a Claude account it does not run on.
const INHERITED_ACCOUNT_ENV = [...STORE_OUTRANKING_ENV, "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODECAST_CC_ACCOUNT"];

const MEMO_FILE = "claude-profile-sessions.json";
const MEMO_LIMIT = 500;

function readMemo(): Record<string, ClaudeProfileChoice> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(defaultConfigDir(), MEMO_FILE), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function remember(conversationId: string, choice: ClaudeProfileChoice): void {
  const { [conversationId]: _old, ...rest } = readMemo();
  const entries = [...Object.entries(rest), [conversationId, choice] as const].slice(-MEMO_LIMIT);
  atomicWriteFile(path.join(defaultConfigDir(), MEMO_FILE), JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
}

// A row never gains a profile (it is set as the row is made), so one that
// answered without stays without, and costs no second read.
const unprofiled = new WeakMap<object, Set<string>>();

/** The profile a conversation runs under, or null. The server row is the
 *  record. This machine's memo covers only a row it could not read, and with
 *  no memo a failed read throws ClaudeProfileLookupError: it never turns a
 *  profile session into a default account one. */
export async function conversationClaudeProfile(server: ClaudeProfileServer, conversationId: string | undefined): Promise<ClaudeProfileChoice | null> {
  if (!conversationId || (server && unprofiled.get(server)?.has(conversationId))) return null;
  let row: ClaudeProfileRow | null = null;
  let failed = false;
  if (server?.getProjectInfo) {
    try {
      row = await server.getProjectInfo(conversationId, { strict: true });
    } catch (err) {
      if (err instanceof Error && err.name === "AuthExpiredError") throw err;
      failed = true;
    }
  }
  if (!row) {
    const memo = readMemo()[conversationId];
    if (memo || !failed) return memo ?? null;
    throw new ClaudeProfileLookupError();
  }
  if (row.claude_profile) return { id: row.claude_profile, model: row.claude_profile_model ?? undefined };
  const known = unprofiled.get(server!) ?? new Set<string>();
  unprofiled.set(server!, known.add(conversationId));
  return null;
}

/** A profile found on this machine's disk, nothing written. */
export type ResolvedClaudeProfile = ClaudeProfileChoice & {
  /** The profile's config dir. */
  dir: string;
  /** `<config dir>/projects`: where this session's transcripts live. */
  projectsDir: string;
};

/** The profile `choice` names, from this machine's disk as it is now. Throws
 *  ClaudeProfileUnavailableError when no profile of that id is here. */
async function findClaudeProfile(choice: ClaudeProfileChoice): Promise<ResolvedClaudeProfile> {
  const found = (await collectClaudeProviderProfileDirs(undefined, { fresh: true })).find((p) => p.profile.id === choice.id);
  if (!found) throw new ClaudeProfileUnavailableError(choice.id);
  return { id: choice.id, model: choice.model, dir: found.dir, projectsDir: path.join(found.dir, "projects") };
}

/** The launch for a resolved profile: the env file the pane sources, the
 *  watcher and the hooks. Only a process that starts calls this. */
async function prepareClaudeProfileLaunch(profile: ResolvedClaudeProfile): Promise<ClaudeProfileLaunch> {
  fs.mkdirSync(defaultConfigDir(), { recursive: true });
  const envFile = path.join(defaultConfigDir(), `claude-profile-${profile.id}.sh`);
  atomicWriteFile(envFile, `export CLAUDE_CONFIG_DIR=${shellQuote(profile.dir)}\n`, { mode: 0o600 });
  // A dir made since boot is watched from now, or this session would not sync.
  watchNewClaudeConfigDirs();
  await installProfileHooks();
  return {
    id: profile.id,
    model: shellSafeModel(profile.model),
    projectsDir: profile.projectsDir,
    prefix: `unset ${INHERITED_ACCOUNT_ENV.join(" ")}; . ${shellQuote(envFile)} && `,
    account: FLEET_GATE_ACCOUNT,
  };
}

/** The launch for profile `id`, from this machine's disk as it is now. Throws
 *  ClaudeProfileUnavailableError when no profile of that id is here. */
export async function claudeProfileLaunch(choice: ClaudeProfileChoice): Promise<ClaudeProfileLaunch> {
  return prepareClaudeProfileLaunch(await findClaudeProfile(choice));
}

/** A profile dir made after `cast setup` has no status or permission hooks,
 *  and otherwise only CLI commands add them: sync them before it launches. */
async function installProfileHooks(): Promise<void> {
  const { readLocalConfig } = await import("./config/readLocalConfig.js");
  const config = readLocalConfig();
  if (messagingOnly(config)) return;
  (await import("./harnessHooksInstall.js")).syncHarnessHooks(config);
}

/** The profile a conversation has and where it is on this machine, or null
 *  when it has none. Reads only: no env file, hooks, watcher or memo, so a
 *  check that starts nothing leaves nothing behind. `requested` is what a
 *  start command carried (null when it named none), and is left out to ask
 *  the conversation. A profile that is not here is reported on the session
 *  and thrown. */
export async function resolveClaudeProfile(
  server: ClaudeProfileServer,
  conversationId: string | undefined,
  requested?: ClaudeProfileChoice | null,
): Promise<ResolvedClaudeProfile | null> {
  const choice = requested !== undefined ? requested : await conversationClaudeProfile(server, conversationId);
  if (!choice) return null;
  try {
    return await findClaudeProfile(choice);
  } catch (err) {
    if (conversationId && err instanceof ClaudeProfileUnavailableError) await server?.setSessionError?.(conversationId, err.message);
    throw err;
  }
}

/** resolveClaudeProfile, then the launch for it, for the places a process
 *  starts. The conversation is remembered here, once the launch is possible. */
export async function claudeProfileLaunchFor(
  server: ClaudeProfileServer,
  conversationId: string | undefined,
  requested?: ClaudeProfileChoice | null,
): Promise<ClaudeProfileLaunch | null> {
  const profile = await resolveClaudeProfile(server, conversationId, requested);
  if (!profile) return null;
  const launch = await prepareClaudeProfileLaunch(profile);
  if (conversationId) remember(conversationId, { id: profile.id, model: profile.model });
  return launch;
}

/** A preflight for a command that is about to stop or replace a running
 *  session: the reason its profile cannot launch, or undefined. */
export async function claudeProfileProblem(server: ClaudeProfileServer, conversationId: string | undefined): Promise<string | undefined> {
  try {
    await resolveClaudeProfile(server, conversationId);
    return undefined;
  } catch (err) {
    if (err instanceof ClaudeProfileUnavailableError) return err.message;
    throw err;
  }
}

/** Where to write a transcript this machine builds for the conversation:
 *  undefined (the default dir) unless it has a profile. */
export async function claudeProfileProjectsDir(server: ClaudeProfileServer, conversationId: string | undefined): Promise<string | undefined> {
  return (await resolveClaudeProfile(server, conversationId))?.projectsDir;
}

/** For a resume's catch: a profile that cannot launch is a failed resume (the
 *  session already says why), anything else still throws. */
export function claudeProfileRefused(err: unknown, log: (line: string) => void): false {
  if (!(err instanceof ClaudeProfileUnavailableError)) throw err;
  log(`Not resuming: ${err.message}`);
  return false;
}

/** A session's transcript for a cwd slug, in whichever config dir holds it,
 *  else where the default dir would put it. */
export function claudeTranscriptAt(cwdSlug: string, sessionId: string): string {
  const paths = claudeProjectsDirs().map((dir) => path.join(dir, cwdSlug, `${sessionId}.jsonl`));
  return paths.find((p) => fs.existsSync(p)) ?? paths[0];
}

/** Whether a resume should keep the copy already in the profile's dir: one as
 *  new as `source`, so a stale copy elsewhere never overwrites it. */
export function keepsProfileCopy(profile: ClaudeProfileLaunch | null, copy: string, source: string): boolean {
  try {
    return !!profile && fs.statSync(copy).mtimeMs >= fs.statSync(source).mtimeMs;
  } catch {
    return false;
  }
}

/** The profile a start_session command names, if it names one. */
export function requestedClaudeProfile(args: { claude_profile?: unknown; model?: unknown }): ClaudeProfileChoice | null {
  if (typeof args.claude_profile !== "string") return null;
  return { id: args.claude_profile, model: typeof args.model === "string" ? args.model : undefined };
}

/**
 * The --model argv of a resume under a profile. The last in-session /model
 * switch wins ("default" means no flag), else the model picked at create. The
 * assistant model names in the transcript are the provider's and are never
 * turned into an alias, which the profile could map elsewhere.
 */
export function claudeProfileModelArgs(jsonlPath: string | undefined, model: string | undefined): string[] {
  const switched = jsonlPath ? claudeModelSwitchFromFile(jsonlPath) : undefined;
  const chosen = switched === "default" ? undefined : shellSafeModel(switched ?? model);
  return chosen ? ["--model", chosen] : [];
}

/** claudeProfileModelArgs as the resume line's fragment. An explicit --model in
 *  the configured flags wins, as on any resume. */
export function claudeProfileModelFlag(jsonlPath: string, model: string | undefined, extraFlags: string): string {
  if (/(^|\s)--model(\s|=)/.test(extraFlags)) return "";
  return claudeProfileModelArgs(jsonlPath, model).map((arg) => ` ${arg}`).join("");
}

/** The model goes on a shell line unquoted, so only the contract's charset
 *  passes, whatever the server or the memo holds. */
function shellSafeModel(model: string | undefined): string | undefined {
  return model && isClaudeProviderModelId(model) ? model : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
