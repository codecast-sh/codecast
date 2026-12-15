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
 *  machine has no record of it. Not terminal for a message (it stays queued and
 *  the delivery is tried again), and a command that cannot wait reports it. The
 *  session never runs on the default account meanwhile. */
export class ClaudeProfileLookupError extends Error {
  constructor() {
    super("Could not read this session's Claude provider profile from the server. Check the connection and try again.");
    this.name = "ClaudeProfileLookupError";
  }
}

// The config dir outranks none of these: an inherited Claude login or key would
// be sent to the profile's endpoint, and CODECAST_CC_ACCOUNT would report the
// session under a Claude account it does not run on.
const INHERITED_ACCOUNT_ENV = [...STORE_OUTRANKING_ENV, "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CODECAST_CC_ACCOUNT"];

const MEMO_FILE = "claude-profile-sessions.json";
const MEMO_LIMIT = 500;

/** What this machine last heard the server say per conversation: its profile,
 *  or null for none. Absent means never asked. */
function readMemo(): Record<string, ClaudeProfileChoice | null> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(defaultConfigDir(), MEMO_FILE), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Written only when the entry changes, so a steady state writes nothing. */
function remember(conversationId: string, choice: ClaudeProfileChoice | null): void {
  const memo = readMemo();
  const { [conversationId]: old, ...rest } = memo;
  const next = choice && { id: choice.id, ...(choice.model ? { model: choice.model } : {}) };
  if (old !== undefined && JSON.stringify(old) === JSON.stringify(next)) return;
  const entries = [...Object.entries(rest), [conversationId, next] as const].slice(-MEMO_LIMIT);
  fs.mkdirSync(defaultConfigDir(), { recursive: true });
  atomicWriteFile(path.join(defaultConfigDir(), MEMO_FILE), JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
}

// What this machine last heard the server say a conversation's profile is:
// the memo (profile or none, on disk) and `unprofiled` (none, in process). A
// conversation can gain or lose a profile after it launches (the new-session
// picker reconfigures a blank session) and a command that told this machine
// can expire or go to another machine, so either can be stale. They answer
// only when the server row cannot be read: every launch reads the row, and
// the row is the answer. Every answer, from a row read or from the profile a
// start_session or resume carries, goes through recordAnswer.
const unprofiled = new WeakMap<object, Set<string>>();

/** What the server last said a conversation's profile is (null for none): kept
 *  in the memo and, for none, in `unprofiled`. A row read and a command's own
 *  args are the same kind of answer. */
function recordAnswer(server: ClaudeProfileServer, conversationId: string, answer: ClaudeProfileChoice | null): void {
  remember(conversationId, answer);
  if (!server) return;
  const none = unprofiled.get(server) ?? new Set<string>();
  if (answer) none.delete(conversationId);
  else none.add(conversationId);
  unprofiled.set(server, none);
}

/** The profile a conversation runs under, or null. The server row is the
 *  record: it is read (strictly) at every launch, and each answer it gives is
 *  kept in the memo (profile or none). A row that cannot be read falls back to
 *  what this machine last heard, and with nothing throws ClaudeProfileLookupError:
 *  a failed read (an expired login included) never turns a profile session
 *  into a default account one, and never stops a session known to have no
 *  profile. */
export async function conversationClaudeProfile(
  server: ClaudeProfileServer,
  conversationId: string | undefined,
  /** The row a caller already read: null when the server has none, undefined
   *  (or left out) when it could not be read, which asks again. */
  known?: ClaudeProfileRow | null,
): Promise<ClaudeProfileChoice | null> {
  if (!conversationId) return null;
  const memo = readMemo()[conversationId];
  let row: ClaudeProfileRow | null = known ?? null;
  let failed = false;
  if (known === undefined && server?.getProjectInfo) {
    try {
      row = await server.getProjectInfo(conversationId, { strict: true });
    } catch {
      failed = true;
    }
  }
  if (!row) {
    if (!failed) return memo ?? null;
    if (server && unprofiled.get(server)?.has(conversationId)) return null;
    if (memo !== undefined) return memo;
    throw new ClaudeProfileLookupError();
  }
  const answer = row.claude_profile ? { id: row.claude_profile, model: row.claude_profile_model ?? undefined } : null;
  recordAnswer(server, conversationId, answer);
  return answer;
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
 *  the conversation (with the row the caller already read, as `known`). A profile that is not here is reported on the session
 *  and thrown. */
export async function resolveClaudeProfile(
  server: ClaudeProfileServer,
  conversationId: string | undefined,
  requested?: ClaudeProfileChoice | null,
  known?: ClaudeProfileRow | null,
): Promise<ResolvedClaudeProfile | null> {
  const choice = requested !== undefined ? requested : await conversationClaudeProfile(server, conversationId, known);
  if (!choice) return null;
  try {
    return await findClaudeProfile(choice);
  } catch (err) {
    if (conversationId && err instanceof ClaudeProfileUnavailableError) await server?.setSessionError?.(conversationId, err.message);
    throw err;
  }
}

/** resolveClaudeProfile, then the launch for it, for the places a process
 *  starts. The conversation is remembered here, once the launch is possible.
 *  A `requested` profile (or null: a start_session that named none) is the
 *  server's answer for the conversation as of this start, so it replaces what
 *  was remembered whether or not the launch can happen, and a launch under a
 *  profile always leaves `unprofiled`. */
export async function claudeProfileLaunchFor(
  server: ClaudeProfileServer,
  conversationId: string | undefined,
  requested?: ClaudeProfileChoice | null,
  known?: ClaudeProfileRow | null,
): Promise<ClaudeProfileLaunch | null> {
  // Recorded before the disk is asked: a profile this machine lacks must not
  // leave the conversation looking unprofiled, or the next launch (a message
  // with no pane) would start it on the default account instead of refusing.
  if (requested !== undefined && conversationId) recordAnswer(server, conversationId, requested);
  const profile = await resolveClaudeProfile(server, conversationId, requested, known);
  if (!profile) return null;
  const launch = await prepareClaudeProfileLaunch(profile);
  if (conversationId) recordAnswer(server, conversationId, { id: profile.id, model: profile.model });
  return launch;
}

/** A preflight for a command that is about to stop or replace a running
 *  session: the reason its profile cannot launch, or undefined. `carried` is
 *  what a resume or move command named (carriedClaudeProfile): the server's
 *  answer for the conversation, recorded like a start_session's. */
export async function claudeProfileProblem(server: ClaudeProfileServer, conversationId: string | undefined, carried?: ClaudeProfileChoice | null): Promise<string | undefined> {
  try {
    if (carried !== undefined && conversationId) recordAnswer(server, conversationId, carried);
    await resolveClaudeProfile(server, conversationId, carried);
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

/** The profile a resume_session or move carries: the choice, null when the
 *  server says the conversation has none, undefined when the command does not
 *  say (an older server), which asks the conversation as before. */
export function carriedClaudeProfile(args: { claude_profile?: unknown; claude_profile_model?: unknown; [key: string]: unknown }): ClaudeProfileChoice | null | undefined {
  if (args.claude_profile === null) return null;
  if (typeof args.claude_profile !== "string") return undefined;
  return { id: args.claude_profile, model: typeof args.claude_profile_model === "string" ? args.claude_profile_model : undefined };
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
