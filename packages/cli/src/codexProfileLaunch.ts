// Running a Codex session under a machine-local profile.
//
// The server knows a profile by id only. This turns the id into the profile's
// CODEX_HOME on this machine at every launch, so a session whose profile moved
// or went away fails instead of running on the machine's own login. The home
// stays local: it goes to the profile's app-server process as an environment
// variable and is on no command line, in no log or error, and in nothing sent
// to the server.

import { isCodexModelId, isCodexProfileId } from "@codecast/shared/contracts/codexProfile";
import { collectCodexProfileHomes } from "./codexProfileInventory.js";
import { CODEX_PROFILE_MEMO, assertProfileShared, createProfileAnswers, profileUnknownIn, type ProfileChoice, type ProfileHomeKind, type ProfileServer } from "./profileShared.js";
import { UndeliverableMessageError } from "./terminalHold.js";

export type CodexProfileChoice = ProfileChoice;

/** The conversation row fields a profile is read from. */
export type CodexProfileRow = { codex_profile?: string | null; codex_profile_model?: string | null; profile_unknown?: string[] };

export type CodexProfileServer = ProfileServer<CodexProfileRow>;

/** The message names the id and nothing about the machine. Terminal for a
 *  message being delivered: a retry finds the same missing profile. */
export class CodexProfileUnavailableError extends UndeliverableMessageError {
  constructor(profileId: string) {
    const named = isCodexProfileId(profileId) ? ` "${profileId}"` : "";
    super(`Codex profile${named} is not on this machine. Restore it, or start a new session.`);
    this.name = "CodexProfileUnavailableError";
  }
}

/** The server could not say whether the conversation has a profile, and this
 *  machine has no record of it. Not terminal for a message (it stays queued),
 *  and the session never runs on the machine's login meanwhile. */
export class CodexProfileLookupError extends Error {
  constructor() {
    super("Could not read this session's Codex profile from the server. Check the connection and try again.");
    this.name = "CodexProfileLookupError";
  }
}

const answers = createProfileAnswers<CodexProfileRow>({
  memoFile: CODEX_PROFILE_MEMO,
  fromRow: (row) => profileUnknownIn(row, "codex") ? undefined : row.codex_profile ? { id: row.codex_profile, model: row.codex_profile_model ?? undefined } : null,
  lookupError: () => new CodexProfileLookupError(),
});

/** How long the profile a pending message arrived with answers for its conversation: a delivery
 *  attempt asks several times (server selection, a pane refusal), all within it. */
const CARRIED_MS = 5 * 60_000;
const carried = new Map<string, { row: CodexProfileRow; at: number }>();

/** The profile the server stamped on a pending message (`conversation_codex_profile`, null for none),
 *  kept so the delivery that follows needs no server read to know it. A message from a server that
 *  does not stamp it (the field is left out) changes nothing: its conversation is read as before. */
export function noteCodexProfileOfMessage(conversationId: string, msg: { conversation_codex_profile?: unknown; conversation_codex_profile_model?: unknown }, now = Date.now()): void {
  for (const [id, entry] of carried) if (now - entry.at > CARRIED_MS) carried.delete(id);
  const id = msg.conversation_codex_profile;
  if (id !== null && typeof id !== "string") return;
  carried.set(conversationId, { row: { codex_profile: id, codex_profile_model: typeof msg.conversation_codex_profile_model === "string" ? msg.conversation_codex_profile_model : null }, at: now });
}

/** The row a message carried for the conversation, while it is recent. */
const carriedRow = (conversationId: string | undefined): CodexProfileRow | undefined => {
  const entry = conversationId ? carried.get(conversationId) : undefined;
  return entry && Date.now() - entry.at <= CARRIED_MS ? entry.row : undefined;
};

/** The profile a conversation runs under, or null (profileShared.ts). */
export const conversationCodexProfile = answers.conversationProfile;

/** A profile found on this machine, nothing started. */
export type ResolvedCodexProfile = Pick<CodexProfileChoice, "id" | "model"> & {
  /** The profile's CODEX_HOME. Local: never reported, logged or put on a command line. */
  home: string;
  /** Which of the account's two homes that is. Safe to record. */
  homeKind: ProfileHomeKind;
};

/** The model goes to the app-server as a parameter, so only the contract's
 *  charset passes, whatever the server or the memo holds. */
function safeModel(model: string | undefined): string | undefined {
  return model && isCodexModelId(model) ? model : undefined;
}

/** The profile `choice` names, from this machine's disk as it is now. Throws
 *  CodexProfileUnavailableError when no profile of that id is here. */
async function findCodexProfile(choice: CodexProfileChoice): Promise<ResolvedCodexProfile> {
  const found = (await collectCodexProfileHomes()).find((p) => p.profile.id === choice.id);
  if (!found) throw new CodexProfileUnavailableError(choice.id);
  return { id: choice.id, model: safeModel(choice.model), home: found.home, homeKind: found.kind };
}

/**
 * The profile a conversation has and where it is on this machine, or null when
 * it has none. `requested` is what a start command carried (null when it named
 * none) and is left out to ask the conversation (with the row the caller
 * already read, as `known`). `recorded` is what this machine's own record of
 * the conversation's thread holds (a profile, or null for none), which answers
 * without a server read. A profile that is not here is reported on the session
 * and thrown.
 */
export async function resolveCodexProfile(
  server: CodexProfileServer,
  conversationId: string | undefined,
  requested?: CodexProfileChoice | null,
  known?: CodexProfileRow | null,
  recorded?: CodexProfileChoice | null,
): Promise<ResolvedCodexProfile | null> {
  // A recorded profile answers first (the thread lives in its home). Then the row a pending message carried, the freshest word of the server.
  const choice = requested !== undefined ? requested : await answers.conversationProfile(server, conversationId, known === undefined && !recorded ? carriedRow(conversationId) : known, recorded);
  if (!choice) return null;
  await assertProfileShared(conversationId, "codex", choice.id);
  try {
    return await findCodexProfile(choice);
  } catch (err) {
    if (conversationId && err instanceof CodexProfileUnavailableError) await server?.setSessionError?.(conversationId, err.message);
    throw err;
  }
}

/** resolveCodexProfile for the places a process starts. A `requested` profile
 *  (or null: a start that named none) is the server's answer for the
 *  conversation as of this start, so it replaces what was remembered whether
 *  or not the launch can happen. */
export async function codexProfileLaunchFor(
  server: CodexProfileServer,
  conversationId: string | undefined,
  requested?: CodexProfileChoice | null,
  known?: CodexProfileRow | null,
): Promise<ResolvedCodexProfile | null> {
  // Recorded before the disk is asked: a profile this machine lacks must not
  // leave the conversation looking unprofiled, or the next launch (a message
  // with no thread) would start it on the machine's login instead of refusing.
  if (requested !== undefined && conversationId) answers.record(server, conversationId, requested);
  const profile = await resolveCodexProfile(server, conversationId, requested, known);
  if (profile && conversationId) answers.record(server, conversationId, { id: profile.id, model: profile.model });
  return profile;
}

/** A preflight for a command that is about to stop or replace a running
 *  session: the reason its profile cannot launch, or undefined. `carried` is
 *  what a resume or move command named (carriedCodexProfile). */
export async function codexProfileProblem(server: CodexProfileServer, conversationId: string | undefined, carried?: CodexProfileChoice | null, recorded?: CodexProfileChoice | null): Promise<string | undefined> {
  try {
    if (carried !== undefined && conversationId) answers.record(server, conversationId, carried);
    await resolveCodexProfile(server, conversationId, carried, undefined, recorded);
    return undefined;
  } catch (err) {
    if (err instanceof CodexProfileUnavailableError) return err.message;
    throw err;
  }
}

/** codexProfileProblem for a resume_session or move command's args. */
export const codexResumeProblem = (server: CodexProfileServer, args: Parameters<typeof carriedCodexProfile>[0], conversationId: string | undefined, recorded?: CodexProfileChoice | null): Promise<string | undefined> =>
  codexProfileProblem(server, conversationId, carriedCodexProfile(args), recorded);

/** The profile a start_session command names, if it names one. */
export function requestedCodexProfile(args: { codex_profile?: unknown; model?: unknown }): CodexProfileChoice | null {
  if (typeof args.codex_profile !== "string") return null;
  return { id: args.codex_profile, model: typeof args.model === "string" ? args.model : undefined };
}

/** The profile a resume_session or move carries: the choice, null when the
 *  server says the conversation has none, undefined when the command does not
 *  say, which asks the conversation. */
export function carriedCodexProfile(args: { codex_profile?: unknown; codex_profile_model?: unknown; [key: string]: unknown }): CodexProfileChoice | null | undefined {
  if (args.codex_profile === null) return null;
  if (typeof args.codex_profile !== "string") return undefined;
  return { id: args.codex_profile, model: typeof args.codex_profile_model === "string" ? args.codex_profile_model : undefined };
}

/** A profile session runs in its profile's app-server and nowhere else. A
 *  terminal pane would start `codex` on the machine's own login, so a launch
 *  that would use one is refused. */
export class CodexProfilePaneError extends CodexProfileUnavailableError {
  constructor(profileId: string) {
    super(profileId);
    this.message = `Codex profile "${profileId}" runs only in the Codex app-server: a pane would start codex on this machine's own login. Check that codex starts on this machine, then try again.`;
    this.name = "CodexProfilePaneError";
  }
}

/** `carried` is what a resume command named (carriedCodexProfile): it answers like a start's `requested`, with no conversation read. */
export async function refuseCodexProfilePane(server: CodexProfileServer, conversationId: string | undefined, recorded?: CodexProfileChoice | null, carried?: CodexProfileChoice | null): Promise<void> {
  const profile = await resolveCodexProfile(server, conversationId, carried, undefined, recorded);
  if (profile) throw new CodexProfilePaneError(profile.id);
}

/** For the fenced runtime, which starts threads on the machine's own server only:
 *  why a conversation under a profile (or one that cannot be told apart from it) cannot start there. */
export async function codexFencedRuntimeRefusal(server: CodexProfileServer, conversationId: string | undefined, recorded?: CodexProfileChoice | null): Promise<string | undefined> {
  try {
    const profile = await resolveCodexProfile(server, conversationId, undefined, undefined, recorded);
    return profile ? `Codex profile "${profile.id}" runs in its own Codex app-server, not in the fenced runtime.` : undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** For a resume's catch: a profile that cannot launch is a failed resume (the
 *  session already says why), anything else goes to `otherwise`. */
export function codexProfileRefused(err: unknown, log: (line: string) => void, otherwise: (err: unknown) => false): false {
  if (!(err instanceof CodexProfileUnavailableError)) return otherwise(err);
  log(`Not resuming: ${err.message}`);
  return false;
}
