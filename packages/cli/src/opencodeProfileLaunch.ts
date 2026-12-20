// Running an OpenCode session under a machine-local profile.
//
// The server knows a profile by id only. This turns the id into the profile's
// XDG tree on this machine at every launch, so a session whose profile moved or
// went away fails instead of running on the machine's own OpenCode login. The
// tree stays local: it reaches the pane through a 0600 file the launch sources,
// so it is on no command line, in no log or error, and in nothing sent to the
// server. A machine with no profile and a session with no stamp meets none of
// this: every entry point answers null first, with no server read, no memo
// write and no file written.
//
// Loaded by dynamic import only (the daemon's boot graph does not hold it).

import * as fs from "fs";
import * as path from "path";
import { isOpencodeModelId, isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";
import { launchBinary } from "./launchCommand.js";
import { opencodeProfileDirs, opencodeProfileEnv, opencodeProfileKeptNames, opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import { opencodeMajorVersion } from "./opencodeProfileCli.js";
import { noteProfileLaunch, waitForProbeMarker } from "./opencodeProfileProbeMarker.js";
import { opencodeProfileDbPath } from "./opencodeProfileStores.js";
import { opencodeDbPath, opencodeStoreProfileId, registeredOpencodeStores, removedOpencodeProfileOfSession, sessionExistsInOpencodeDb } from "./opencodeStorage.js";
import { OPENCODE_PROFILE_MEMO, assertProfileShared, createProfileAnswers, profileUnknownIn, type ProfileChoice, type ProfileServer } from "./profileShared.js";
import { execFileAsync, whichBin } from "./proc.js";
import { UndeliverableMessageError } from "./terminalHold.js";

export type OpencodeProfileChoice = ProfileChoice;

/** The conversation row fields a profile is read from. */
export type OpencodeProfileRow = { opencode_profile?: string | null; opencode_profile_model?: string | null; profile_unknown?: string[] };

export type OpencodeProfileServer = ProfileServer<OpencodeProfileRow>;

/** The message names the id and nothing about the machine. Terminal for a
 *  message being delivered: a retry finds the same missing profile. */
export class OpencodeProfileUnavailableError extends UndeliverableMessageError {
  constructor(profileId: string) {
    const named = isOpencodeProfileId(profileId) ? ` "${profileId}"` : "";
    super(`OpenCode profile${named} is not on this machine. Restore it, or start a new session.`);
    this.name = "OpencodeProfileUnavailableError";
  }
}

/** A profile session this machine will not launch, rebuild, fork or hand off (the message says which). Terminal for a message. */
export class OpencodeProfileRefusedError extends UndeliverableMessageError {
  constructor(message: string) {
    super(message);
    this.name = "OpencodeProfileRefusedError";
  }
}

/** The server could not say whether the conversation has a profile, and this
 *  machine has no record of it. Not terminal for a message (it stays queued),
 *  and the session never runs on the machine's login meanwhile. */
export class OpencodeProfileLookupError extends Error {
  constructor() {
    super("Could not read this session's OpenCode profile from the server. Check the connection and try again.");
    this.name = "OpencodeProfileLookupError";
  }
}

const MEMO_FILE = OPENCODE_PROFILE_MEMO;

const answers = createProfileAnswers<OpencodeProfileRow>({
  memoFile: MEMO_FILE,
  fromRow: (row) => profileUnknownIn(row, "opencode") ? undefined : row.opencode_profile ? { id: row.opencode_profile, model: row.opencode_profile_model ?? undefined } : null,
  lookupError: () => new OpencodeProfileLookupError(),
});

/** How long the profile a pending message, a resume or a start arrived with answers for its conversation: a delivery
 *  or a restart asks several times, all within it. */
const CARRIED_MS = 5 * 60_000;
const carried = new Map<string, { row: OpencodeProfileRow; at: number }>();

function carry(conversationId: string, profile: unknown, model: unknown, now = Date.now()): void {
  for (const [id, entry] of carried) if (now - entry.at > CARRIED_MS) carried.delete(id);
  if (profile !== null && typeof profile !== "string") return;
  carried.set(conversationId, { row: { opencode_profile: profile, opencode_profile_model: typeof model === "string" ? model : null }, at: now });
}

/** The profile the server stamped on a pending message (`conversation_opencode_profile`, null for none), kept so a
 *  relaunch that follows (a restart or an agent switch sends no profile of its own) needs no server read to know it.
 *  A message from a server that does not stamp it (the field is left out) changes nothing. */
export function noteOpencodeProfileOfMessage(conversationId: string, msg: { conversation_opencode_profile?: unknown; conversation_opencode_profile_model?: unknown }, now = Date.now()): void {
  carry(conversationId, msg.conversation_opencode_profile, msg.conversation_opencode_profile_model, now);
}

/** The row a message, resume or start carried for the conversation, while it is recent. */
export const carriedRow = (conversationId: string | undefined): OpencodeProfileRow | undefined => {
  const entry = conversationId ? carried.get(conversationId) : undefined;
  return entry && Date.now() - entry.at <= CARRIED_MS ? entry.row : undefined;
};

/** Whether this machine has anything of profiles: the profiles root, or the memo of what the server said. Two stats.
 *  Without either, a conversation that no stamp, command or store says otherwise about has no profile. */
function profilesPresent(): boolean {
  return fs.existsSync(opencodeProfilesRoot()) || fs.existsSync(path.join(defaultConfigDir(), MEMO_FILE));
}

/** The profile a conversation runs under, or null (profileShared.ts). */
export const conversationOpencodeProfile = answers.conversationProfile;

/** The model goes on a shell line unquoted, so only the contract's charset passes, whatever the server or the memo holds. */
const safeModel = (model: string | undefined): string | undefined => (model && isOpencodeModelId(model) ? model : undefined);

/** A profile found on this machine, nothing started. */
export type ResolvedOpencodeProfile = { id: string; model?: string };

/** The profile `choice` names, from this machine's disk as it is now: a real directory under the profiles root with
 *  the data dir OpenCode keeps its login in. Throws OpencodeProfileUnavailableError when there is none. */
function findOpencodeProfile(choice: OpencodeProfileChoice): ResolvedOpencodeProfile {
  try {
    const { dir, data } = opencodeProfileDirs(choice.id);
    // Each level on its own: lstat follows a link in the middle of a path, and a link is not a profile.
    if ([dir, data, path.join(data, "opencode")].every((p) => fs.lstatSync(p).isDirectory())) return { id: choice.id, model: safeModel(choice.model) };
  } catch {}
  throw new OpencodeProfileUnavailableError(choice.id);
}

/** The profile whose store holds `sessionId`, or null (the machine's store, or none). The in-memory session-to-store
 *  map is empty for an idle session after a daemon restart (the watcher resumes from its saved position and does not
 *  announce it again), so a profile store is scanned first, which fills the map; a miss is cached per store signature.
 *  A machine with no profile store opens nothing. */
function storeHolder(sessionId: string | undefined, scanned = false): string | null {
  if (!sessionId) return null;
  if (!scanned && registeredOpencodeStores().length > 0) sessionExistsInOpencodeDb(sessionId);
  return opencodeStoreProfileId(sessionId);
}

/** The profile that owns `sessionId` through its store, or null: the store holder, unless the machine's own store holds
 *  the session too (a profile seeded with a copy of it), which makes it the machine's. */
function ownerProfile(sessionId: string | undefined, scanned = false): string | null {
  const holder = storeHolder(sessionId, scanned);
  return holder && !sessionExistsInOpencodeDb(sessionId as string, opencodeDbPath()) ? holder : null;
}

/** The refusal of a session that lived in a profile that has been removed from this machine: no store holds it now, so
 *  nothing else would stop a resume, fork or rebuild from putting it in the machine's store on the machine's login.
 *  null when the session is not one, or when the machine's own store holds it (a removed profile seeded with a copy of
 *  it): that one is the machine's. Opens the machine's store only for a session already on the list. */
function removedProfileRefusal(sessionId: string | undefined): OpencodeProfileRefusedError | null {
  const removed = sessionId ? removedOpencodeProfileOfSession(sessionId) : null;
  if (!removed || sessionExistsInOpencodeDb(sessionId as string, opencodeDbPath())) return null;
  const named = isOpencodeProfileId(removed) ? ` "${removed}"` : "";
  return new OpencodeProfileRefusedError(`This session lived in OpenCode profile${named}, which was removed from this machine. Restore the profile, or start a new session: it is not resumed, forked or rebuilt on this machine's own login.`);
}

/**
 * The profile a conversation has, or null when it has none. `requested` is what a
 * start or resume command carried (null when it named none) and is left out to
 * ask: the row a message or command carried, else the server row (strict). The
 * store that holds `sessionId` overrides both: a session in a profile's store
 * runs under that profile, whatever was carried or the row says. A profile that
 * is not here is reported on the session and thrown.
 */
export async function resolveOpencodeProfile(
  server: OpencodeProfileServer,
  conversationId: string | undefined,
  requested?: OpencodeProfileChoice | null,
  sessionId?: string,
  /** The caller just ran `sessionExistsInOpencodeDb(sessionId)`, so the holder is known: it is not scanned for again. */
  scanned = false,
): Promise<ResolvedOpencodeProfile | null> {
  const known = requested === undefined ? carriedRow(conversationId) : undefined;
  // The store that holds the session names its profile whatever was carried or the server row says (a session a
  // watcher found in a profile's store has no profile on its row, and the server answers "none" for it), unless the
  // machine's own store holds it too (a profile seeded with a copy of it): that session is the machine's.
  const store = ownerProfile(sessionId, scanned);
  const removed = store ? null : removedProfileRefusal(sessionId);
  if (removed) {
    if (conversationId) await server?.setSessionError?.(conversationId, removed.message);
    throw removed;
  }
  // Nothing on this machine and nothing carried that names a profile: none, with no read and nothing written.
  if (requested === undefined && !store && !known?.opencode_profile && !profilesPresent()) return null;
  let choice: OpencodeProfileChoice | null;
  if (store) {
    const named = requested !== undefined ? requested : known?.opencode_profile ? { id: known.opencode_profile, model: known.opencode_profile_model ?? undefined } : null;
    choice = { id: store, ...(named?.id === store && named.model ? { model: named.model } : {}) };
  } else {
    choice = requested !== undefined ? requested : await answers.conversationProfile(server, conversationId, known);
  }
  if (!choice) return null;
  await assertProfileShared(conversationId, "opencode", choice.id);
  try {
    return findOpencodeProfile(choice);
  } catch (err) {
    if (conversationId && err instanceof OpencodeProfileUnavailableError) await server?.setSessionError?.(conversationId, err.message);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The launch
// ---------------------------------------------------------------------------

/** OpenCode v2 has `--standalone`, which a profile launch needs: without it a v2 TUI attaches to the machine's
 *  background service and runs on the machine's login. v1 has no such flag, so a profile cannot run there. */
let v2Seen = false;
export async function requireOpencodeV2(profileId: string): Promise<void> {
  if (v2Seen) return;
  const env = { ...opencodeProfileEnv(profileId), PATH: agentSpawnPath() };
  const bin = whichBin(launchBinary("opencode"), env.PATH);
  if (!bin) throw new OpencodeProfileRefusedError("OpenCode is not installed, or not on PATH. Install OpenCode to use profiles.");
  let major: number | null = null;
  try {
    major = opencodeMajorVersion((await execFileAsync(bin, ["--version"], { env, encoding: "utf8", timeout: 15_000 })).stdout);
  } catch {}
  if (major === null) throw new OpencodeProfileRefusedError("Could not read OpenCode's version. Update OpenCode to use profiles.");
  if (major < 2) throw new OpencodeProfileRefusedError(`This OpenCode is version ${major}. Profiles need OpenCode v2: update OpenCode to use profiles.`);
  v2Seen = true;
}

/** Tests only: forget that a v2 was seen, and every profile a message, resume or start carried. */
export const resetOpencodeVersionProbeForTests = (): void => { v2Seen = false; carried.clear(); };

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** The sourced file: it drops every name the shell holds that the profile does not keep (opencodeProfileEnv.ts's
 *  allowlist, so a name nobody listed never reaches OpenCode), then sets the profile's roots and credential pointers. */
function envFileText(id: string): string {
  const { names, prefix } = opencodeProfileKeptNames();
  // The shell can only name what the loop below can read out of `env`: plain identifiers (a Windows name with a
  // parenthesis never reaches a POSIX shell). TMUX and TMUX_PANE hold a socket path and a pane id, no login.
  // A name that is not an identifier (`MY-KEY=...`, `BASH_FUNC_f%%=...`) is out of the loop's reach: bash passes it to
  // its children and `unset` cannot name it, while dash drops it. So under bash such a name can survive into OpenCode.
  const keep = [...names.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)), `${prefix}*`, "TMUX", "TMUX_PANE", "PWD", "OLDPWD", "SHLVL", "_"].join("|");
  const env = opencodeProfileEnv(id, {});
  const exports = ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "CLOUDSDK_CONFIG"]
    .map((name) => `${name}=${shellQuote(env[name] as string)}`);
  return [
    "for __codecast_name in $(command env | command sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p'); do",
    '  case "$__codecast_name" in',
    `    ${keep}) ;;`,
    '    *) unset "$__codecast_name" 2>/dev/null ;;',
    "  esac",
    "done",
    "unset __codecast_name",
    `export ${exports.join(" ")}`,
    "",
  ].join("\n");
}

export type OpencodeProfileLaunch = ResolvedOpencodeProfile & {
  /** Put directly in front of the opencode command. It ends in `&&`, so a launch that cannot set the profile starts nothing. */
  prefix: string;
  /** The argv of a launch under the profile: the profile's model in place of any `-m`, `--standalone` last. */
  args(args: string[], model?: string): string[];
  /** `args` for a command line already built (a resume's), binary first. */
  command(line: string, model?: string): string;
};

/** The model flag and `--standalone` of a launch under a profile. A model in the profile replaces whatever `-m` the
 *  configured args or the catalog put there. */
function profileArgs(args: string[], model: string | undefined): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--standalone") continue;
    if (model && (arg === "-m" || arg === "--model")) { i++; continue; }
    if (model && /^(-m|--model)=/.test(arg)) continue;
    out.push(arg);
  }
  if (model) out.push("-m", model);
  out.push("--standalone");
  return out;
}

/** The launch for a resolved profile: the env file the pane sources. Only a process that starts calls this. */
async function prepareOpencodeProfileLaunch(profile: ResolvedOpencodeProfile): Promise<OpencodeProfileLaunch> {
  // The models probe (opencodeProfileModels.ts) holds a marker while it runs OpenCode on this login, and a second
  // OpenCode on it would race the probe's token refresh. The note goes first: a probe that takes the marker after it
  // sees the note and skips, and one that took it before is waited for. One stat when no probe runs.
  noteProfileLaunch(profile.id);
  await waitForProbeMarker(profile.id);
  await requireOpencodeV2(profile.id);
  fs.mkdirSync(defaultConfigDir(), { recursive: true });
  const envFile = path.join(defaultConfigDir(), `opencode-profile-${profile.id}.sh`);
  atomicWriteFile(envFile, envFileText(profile.id), { mode: 0o600 });
  return launchWithModel({ ...profile, prefix: `. ${shellQuote(envFile)} && ` }, profile.model);
}

/** `launch` with `fallback` as the model of an `args` or `command` call that names none. */
function launchWithModel(launch: Pick<OpencodeProfileLaunch, "id" | "prefix">, fallback: string | undefined): OpencodeProfileLaunch {
  return {
    ...launch,
    model: fallback,
    args: (args, model) => profileArgs(args, safeModel(model) ?? fallback),
    command: (line, model) => {
      const [binary, ...rest] = line.split(" ");
      return [binary, ...profileArgs(rest, safeModel(model) ?? fallback)].join(" ");
    },
  };
}

/** The profile a start_session command names, if it names one (null: it names none). */
export function requestedOpencodeProfile(args: { opencode_profile?: unknown; model?: unknown }): OpencodeProfileChoice | null {
  if (typeof args.opencode_profile !== "string") return null;
  return { id: args.opencode_profile, model: typeof args.model === "string" ? args.model : undefined };
}

/** The profile a resume_session or move carries: the choice, null when the server says the conversation has none,
 *  undefined when the command does not say (an older server), which asks as before. */
export function carriedOpencodeProfile(args: { opencode_profile?: unknown; opencode_profile_model?: unknown; [key: string]: unknown }): OpencodeProfileChoice | null | undefined {
  if (args.opencode_profile === null) return null;
  if (typeof args.opencode_profile !== "string") return undefined;
  return { id: args.opencode_profile, model: typeof args.opencode_profile_model === "string" ? args.opencode_profile_model : undefined };
}

/** What a start, resume or blank launch records of the answer it carried: kept in process for the next asks (the
 *  delivery that follows a restart), and in the memo only on a machine that has profiles. */
function noteAnswer(server: OpencodeProfileServer, conversationId: string | undefined, answer: OpencodeProfileChoice | null | undefined): void {
  if (answer === undefined || !conversationId) return;
  carry(conversationId, answer ? answer.id : null, answer?.model);
  if (answer || profilesPresent()) answers.record(server, conversationId, answer);
}

/**
 * The launch under the profile a conversation has, or null when it has none. For
 * the places a process starts. `requested` is what a start command carried (null
 * when it named none). Recorded before the disk is asked: a profile this machine
 * lacks must not leave the conversation looking unprofiled, or the next launch
 * would start it on the machine's login instead of refusing.
 */
export async function opencodeProfileLaunchFor(
  server: OpencodeProfileServer,
  conversationId: string | undefined,
  requested?: OpencodeProfileChoice | null,
  sessionId?: string,
  /** Runs once the profile is found and before anything is made (a probe, a file). */
  beforePrepare?: (profile: ResolvedOpencodeProfile) => Promise<void>,
): Promise<OpencodeProfileLaunch | null> {
  const plan = await planOpencodeProfileLaunch(server, conversationId, requested, sessionId, beforePrepare);
  return plan ? plan.launch() : null;
}

/** A profile found and checked, with nothing made yet: the probe and the env file wait for `launch`. */
type OpencodeProfilePlan = { profile: ResolvedOpencodeProfile; launch(): Promise<OpencodeProfileLaunch> };

async function planOpencodeProfileLaunch(
  server: OpencodeProfileServer,
  conversationId: string | undefined,
  requested: OpencodeProfileChoice | null | undefined,
  sessionId: string | undefined,
  beforePrepare?: (profile: ResolvedOpencodeProfile) => Promise<void>,
  scanned?: boolean,
): Promise<OpencodeProfilePlan | null> {
  noteAnswer(server, conversationId, requested);
  const profile = await resolveOpencodeProfile(server, conversationId, requested, sessionId, scanned);
  if (!profile) return null;
  await beforePrepare?.(profile);
  const launch = async (): Promise<OpencodeProfileLaunch> => {
    const made = await prepareOpencodeProfileLaunch(profile).catch(async (err) => {
      if (conversationId && err instanceof OpencodeProfileRefusedError) await server?.setSessionError?.(conversationId, err.message);
      throw err;
    });
    if (conversationId) answers.record(server, conversationId, { id: profile.id, model: profile.model });
    return made;
  };
  return { profile, launch };
}

/** opencodeProfileLaunchFor for a start_session command's args. */
export const startOpencodeProfileLaunch = (server: OpencodeProfileServer, conversationId: string | undefined, args: { opencode_profile?: unknown; model?: unknown }) =>
  opencodeProfileLaunchFor(server, conversationId, requestedOpencodeProfile(args));

/** What a resume under a profile will run, decided before anything changes. */
export type OpencodeResumePlan = {
  id: string;
  /** The profile's prefix and the resume line under it, `line` being the line the machine would run (its own `-m`
   *  kept, `--standalone` added). Probes OpenCode and writes the env file, so it runs only for a process that starts. */
  prepare(line: string): Promise<[prefix: string, line: string]>;
};

/** The resume plan of a session: what the command carried answers first (noted by the preflight), then the profile of
 *  the store that holds the session, which wins over both. A session the profile's store lacks cannot be rebuilt, which
 *  would put it in the machine's store: refused before anything changes. A resume of a session already running makes
 *  no `prepare` call, so it probes and writes nothing. The line a resume carries already holds the model it names
 *  (resumeCommand.ts maps a catalog model to its CLI alias), so the profile adds none: like Codex, whose thread/resume
 *  names no model, a resume keeps the session's own, and the profile's stored model never overrides an in-session switch.
 *  `scanned`: the caller just ran `sessionExistsInOpencodeDb(sessionId)` (the daemon's rebuild check does), so the
 *  stores are not opened a second time to find the holder. */
export async function opencodeResumeLaunch(server: OpencodeProfileServer, conversationId: string | undefined, sessionId: string, scanned = false): Promise<OpencodeResumePlan | null> {
  const plan = await planOpencodeProfileLaunch(server, conversationId, undefined, sessionId, async (profile) => {
    if (sessionExistsInOpencodeDb(sessionId, opencodeProfileDbPath(profile.id))) return;
    const message = `Can't resume this session under OpenCode profile "${profile.id}": the profile has no copy of it, and rebuilding one is not supported for profiles yet.`;
    if (conversationId) await server?.setSessionError?.(conversationId, message);
    throw new OpencodeProfileRefusedError(message);
  }, scanned);
  if (!plan) return null;
  return { id: plan.profile.id, prepare: async (line) => { const launch = await plan.launch(); return [launch.prefix, launchWithModel(launch, undefined).command(line)]; } };
}

/** The launch of a blank pane for a conversation (a delivery with no session yet): its prefix, the profile id and the
 *  function the pane's own args pass through, so a configured `-m` is replaced once, never doubled. */
export async function opencodeBlankLaunch(server: OpencodeProfileServer, conversationId: string) {
  const launch = await opencodeProfileLaunchFor(server, conversationId);
  return launch ? { prefix: launch.prefix, launchArgs: (args: string[]) => launch.args(args), opencodeProfile: launch.id } : { prefix: "" };
}

// ---------------------------------------------------------------------------
// Preflights and refusals
// ---------------------------------------------------------------------------

const CANNOT = "OpenCode profile sessions can't be forked, rebuilt, handed off or switched to another agent yet";

/** A preflight for a resume_session command that is about to stop or replace a running session: the reason its
 *  profile cannot launch, or undefined. The profile the command carries is noted, so the launch that follows asks
 *  nobody. A fork, rebuild or agent switch of a profile session is refused here, before anything changes. */
export async function opencodeResumeProblem(
  server: OpencodeProfileServer,
  args: { [key: string]: unknown },
  conversationId: string | undefined,
): Promise<string | undefined> {
  try {
    const choice = carriedOpencodeProfile(args);
    noteAnswer(server, conversationId, choice);
    const parentId = typeof args.parent_session_id === "string" ? args.parent_session_id : undefined;
    const parent = ownerProfile(parentId);
    const parentRemoved = parent ? null : removedProfileRefusal(parentId);
    if (parentRemoved) {
      if (conversationId) await server?.setSessionError?.(conversationId, parentRemoved.message);
      return parentRemoved.message;
    }
    const profile = await resolveOpencodeProfile(server, conversationId, choice, typeof args.session_id === "string" ? args.session_id : undefined);
    if (!profile && !parent) return undefined;
    const refused = args.fork === true || args.fork_api === true || args.fork_fast_path === true || args.switch_agent === true || args.force_reconstitute === true || parent !== null;
    if (!refused) return undefined;
    if (conversationId) await server?.setSessionError?.(conversationId, `${CANNOT}.`);
    return `${CANNOT}.`;
  } catch (err) {
    if (err instanceof OpencodeProfileUnavailableError || err instanceof OpencodeProfileRefusedError) return err.message;
    throw err;
  }
}
