// The pieces every client's profile support shares: the memo of what this
// machine last heard the server say about a conversation's profile, and the
// heartbeat side of its profile inventory (a cached report, recollected in the
// background and attached to a beat when it changed).
//
// The memo is what this machine last heard the server say about a
// conversation's profile, for one client. The server row is the record: it is
// read (strictly) at a launch, and each answer it gives is kept in a memo file
// (a profile, or none) and, for none, in process. Two shortcuts skip the read:
// a profile this machine's own record of the conversation's thread holds
// (Codex: the thread lives in that home), and a record that holds none while
// the memo agrees it is none. A row that cannot be read falls back to what this
// machine last heard, and with nothing throws the client's lookup error: a
// failed read (an expired login included) never turns a profile session into a
// default login one. No memo entry is not "none": a conversation can first
// launch here from a message or a fork import, which record nothing, so only
// the row (or an earlier answer) says it has none. Rows a pending message
// carries are the same kind of shortcut (the daemon passes them as `known`).

import * as fs from "fs";
import * as path from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { defaultConfigDir } from "./config/configDir.js";
import { UndeliverableMessageError } from "./terminalHold.js";

/** Which of a machine's two Codex homes a profile's threads live in: the
 *  machine's own (the profile is the account signed in there) or the
 *  profile's snapshot dir. A kind, never a path. */
export type ProfileHomeKind = "machine" | "profile";

/** Where a conversation's thread lives: a profile, and which of its homes. */
export type CodexHomePin = { id: string; home: ProfileHomeKind };

/** A session's profile: its id, and the profile model picked at create. */
export type ProfileChoice = { id: string; model?: string };

/** The server calls a profile read needs, as SyncService has them. `strict`
 *  makes a read that failed throw, instead of answering null as a conversation
 *  without a row. */
export type ProfileServer<Row> = {
  getProjectInfo?: (conversationId: string, opts?: { strict?: boolean }) => Promise<Row | null>;
  setSessionError?: (conversationId: string, error?: string) => Promise<void>;
} | null | undefined;

/** A profile or saved account a conversation's extra server may not use: it was not shared (cast server share). Terminal for a message being delivered, since a retry meets the same share list. */
export class ProfileNotSharedError extends UndeliverableMessageError {}

/** A trigger's pinned account this machine cannot launch on. Terminal for a message being delivered, so the person sees it on the session instead of a reply retrying in silence. */
export class PinUnavailableError extends UndeliverableMessageError {}

/**
 * Before a profile launches for a conversation that syncs to an extra server: throws unless that server was shared
 * this profile. The command's own arguments are checked at admission (servers/lanes.ts); this is the same rule for
 * the profile a resume or a delivered message reads from the server's own row. Nothing on a single-server machine,
 * and nothing for a conversation of the default server. While the machine has not collected that agent's profiles
 * yet it asks again (a resume or a delivery cannot be answered "later"), and past a fixed wait it is refused with the
 * unreadable inventory named (servers/shareOut.ts PROFILE_WAIT_MS).
 */
export async function assertProfileShared(conversationId: string | undefined, agent: "claude" | "codex" | "opencode", profileId: string): Promise<void> {
  if (!conversationId) return;
  // Both loaded only now: the daemon's static graph holds neither (servers/router.ts is a leaf, boot.ts the router's own).
  if (!(await import("./servers/router.js")).router.current) return;
  const why = await (await import("./servers/boot.js")).profileGate(conversationId, agent, profileId);
  if (why) throw new ProfileNotSharedError(`Not launched: ${why}`);
}

/** The same rule for a saved Claude account (the pin on the conversation's row, or one a command named): an extra server's conversation launches on none. */
export async function assertAccountShared(conversationId: string | undefined, account: string | null | undefined): Promise<void> {
  if (!conversationId || !account) return;
  if (!(await import("./servers/router.js")).router.current) return;
  const why = (await import("./servers/boot.js")).accountGate(conversationId);
  if (why) throw new ProfileNotSharedError(`Not launched: ${why}`);
}

/** Whether a launch runs on the account a trigger pins. The saved account that runs is compared (`profile`), since a pooled
 *  copy launches through the shared store under the store's name. A launch with no `account` is the machine's own login:
 *  it is not the pin's credential, even on a machine signed in to that account. */
export const launchesOnPin = (launch: { prefix: string; account?: string; profile?: string }, pin: string): boolean => !!launch.prefix && !!launch.account && launch.profile === pin;

/** What `launchAccountPrefix` answers for a launch of `conversationId` on `account`, after the gate: the one way a launch resolves a saved Claude account. */
export async function launchAccountOf(conversationId: string | undefined, account: string | undefined, warn?: (msg: string) => void, opts?: { pinBy?: "person" | "machine" | "task" }): Promise<{ prefix: string; account?: string; profile?: string }> {
  await assertAccountShared(conversationId, account);
  const { launchAccountPrefix, pinsPoolCopy } = await import("./ccAccounts.js");
  const launch = launchAccountPrefix(account, warn, { pinBy: opts?.pinBy === "task" ? "person" : opts?.pinBy });
  // A trigger's pin is a choice about who pays: an account this machine cannot launch on stops the resume, which
  // would otherwise land on the keychain login with an empty prefix.
  if (opts?.pinBy === "task" && account && !launchesOnPin(launch, account)) {
    const { PIN_NEVER_FALLS_BACK } = await import("@codecast/shared/contracts/triggerAgent");
    // No account name: this lands on the session's error, which whoever may see the session reads. The trigger's own log names it.
    const why = pinsPoolCopy(account) ? "is a shared one, and this machine is not running on it now. Move the machine to it in Settings, or change the trigger's account" : "is signed out on this machine. Sign in again from Settings";
    throw new PinUnavailableError(`The account this trigger is pinned to ${why}. ${PIN_NEVER_FALLS_BACK}`);
  }
  // The shell checks again: the credential can go, and the store or the login can change account, before the line runs.
  if (opts?.pinBy === "task" && account) return { ...launch, prefix: (await import("./fixedPinLaunch.js")).fixedPinPrefix(launch, account) };
  return launch;
}

export type ResumePin = { cc_account: string | null; cc_account_auto?: boolean; cc_pin_fixed?: boolean };
type PinServer = {
  pinForResume(id: string): Promise<ResumePin | null>;
  getProjectInfo?(id: string, opts?: { strict?: boolean }): Promise<ResumePin | null>;
};

const FIXED_PINS_MEMO = "claude-fixed-pins.json";
/** The trigger pins this machine knows, by conversation: only a fixed pin is written. A run's own machine writes it when it
 *  registers the run (rememberFixedPin), and every read of the server writes what it hears. */
const fixedPins = createProfileAnswers<ResumePin>({
  memoFile: FIXED_PINS_MEMO,
  fromRow: (row) => (row.cc_pin_fixed && row.cc_account ? { id: row.cc_account } : null),
  lookupError: () => new Error("unreachable: a read that fails with nothing remembered answers none"),
});

/** A trigger's run was registered as `conversationId` on its pinned account, or its pinned provider profile (which the
 *  profile memo keeps, as it keeps every profile session's): remember it, for the day the server cannot be read. */
export async function rememberFixedPin(conversationId: string, pin: { account?: string; profile?: string }): Promise<void> {
  if (pin.profile) (await import("./claudeProfileLaunch.js")).rememberClaudeProfile(conversationId, { id: pin.profile });
  else if (pin.account) fixedPins.record(null, conversationId, { id: pin.account });
}

/** The pin a resume reads for a conversation: the server's answer for a parked row (accountSwitch.pinForResume), else the
 *  raw row's (`known`: a row the caller read, null for none, undefined for one that could not be read). Either one carries
 *  `cc_pin_fixed`, which marks the pin as a trigger's and not a person's, so a resume that cannot launch on it fails and
 *  never lands on the machine's own login. A pin neither read can say is unknown, not none: it is the fixed pin this machine
 *  remembers for the conversation, which launches or stops as a fixed pin does. A conversation it remembers none for
 *  answers none, as it always did (an ordinary session is not held back by a server that cannot be reached). */
export async function resumePinOf(sync: PinServer | null | undefined, conversationId: string, known?: ResumePin | null): Promise<ResumePin | null> {
  if (!sync) return known ?? null;
  const row = (await sync.pinForResume(conversationId).catch(() => null)) ?? (known !== undefined ? known : await sync.getProjectInfo?.(conversationId, { strict: true }).catch(() => undefined));
  if (row) {
    // What the server says now is what holds: a pin it no longer calls fixed (a person moved the run) leaves the memo.
    if (row.cc_pin_fixed && row.cc_account) fixedPins.record(sync as never, conversationId, { id: row.cc_account });
    else if (readMemoFile(FIXED_PINS_MEMO).entries[conversationId]) fixedPins.record(sync as never, conversationId, null);
    return row;
  }
  // A row the server answers null for (a read that finds no row to judge) says nothing against a pin this machine remembers.
  const kept = await fixedPins.conversationProfile(sync as never, conversationId, undefined, null);
  return kept ? { cc_account: kept.id, cc_pin_fixed: true } : null;
}
/** Who chose a pin: the trigger (never replaced), the machine (yields when spent) or a person. */
export const pinByOf = (pin: Partial<ResumePin> | null | undefined): "task" | "machine" | undefined => (pin?.cc_pin_fixed ? "task" : pin?.cc_account_auto ? "machine" : undefined);

/** The pin a blank launch of a conversation takes: the server's answer for a parked row, else the raw row it already read,
 *  and who chose it (a person unless the row says the trigger or the machine did). */
export async function blankLaunchPin(sync: PinServer | null | undefined, conversationId: string, info: ResumePin | null | undefined): Promise<{ pin?: string; pinBy: "person" | "machine" | "task" }> {
  const read = await resumePinOf(sync, conversationId, info);
  return { pin: read?.cc_account ?? undefined, pinBy: pinByOf(read) ?? "person" };
}

/** The account an SDK session starts on: the pin's, and who chose it (a trigger's pin is never replaced). */
export async function sdkStartAccount(sync: Parameters<typeof resumePinOf>[0], conversationId: string): Promise<{ account?: string; accountPinBy?: "machine" | "task" }> {
  const pin = await resumePinOf(sync, conversationId);
  return { account: pin?.cc_account ?? undefined, ...(pinByOf(pin) ? { accountPinBy: pinByOf(pin) } : {}) };
}

/** The account an SDK session resumes on: the same answer, else the one it was started with. An answer names who chose it
 *  ("person" too), and no answer names no one, so the pin the session started with is kept: a person who pinned the
 *  account the machine had chosen is not read as the machine still choosing it. */
export async function sdkResumeAccount(sync: Parameters<typeof resumePinOf>[0], conversationId: string, saved: string | undefined): Promise<{ account?: string; pinBy?: "person" | "machine" | "task" }> {
  const pin = await resumePinOf(sync, conversationId);
  return pin ? { account: pin.cc_account ?? undefined, pinBy: pinByOf(pin) ?? "person" } : { account: saved };
}

/** A preflight for a command that is about to stop a session (switch_claude_backend): why the pin the server holds for its conversation may not launch, or undefined. Reads the pin only when the conversation belongs to an extra server. */
export async function accountProblem(server: { pinForResume?: (conversationId: string) => Promise<{ cc_account: string | null } | null> } | null | undefined, conversationId: string): Promise<string | undefined> {
  if (!(await import("./servers/router.js")).router.current) return undefined;
  const why = (await import("./servers/boot.js")).accountGate(conversationId);
  if (!why) return undefined;
  const pin = await server?.pinForResume?.(conversationId).catch(() => null);
  return pin?.cc_account ? `Not switched: ${why}` : undefined;
}

/** The memo keeps the newest of this many answers (what Claude's memo always kept)... */
const MEMO_LIMIT = 500;
/** ...and lets a profile answer go once no launch or read has confirmed it for this long. */
const MEMO_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** An answer that is confirmed again is stamped again at most this often, so a steady state writes nothing. */
const MEMO_TOUCH_MS = 24 * 60 * 60 * 1000;

/** What the memo file holds per conversation: a profile answer with when it was last confirmed, or null for none. */
type MemoEntry = (ProfileChoice & { at?: number }) | null;

/** The answer without its stamp. */
const choiceOf = (entry: MemoEntry | undefined): ProfileChoice | null | undefined =>
  entry ? { id: entry.id, ...(entry.model ? { model: entry.model } : {}) } : entry;

/** The memo files, one per client: what this machine last heard (or launched with) for each conversation's profile. */
export const CLAUDE_PROFILE_MEMO = "claude-profile-sessions.json";
export const CODEX_PROFILE_MEMO = "codex-profile-sessions.json";
export const OPENCODE_PROFILE_MEMO = "opencode-profile-sessions.json";

const memoFilePath = (memoFile: string): string => path.join(defaultConfigDir(), memoFile);

/** What a memo file holds per conversation. `unreadable` is a file that exists and cannot be parsed: what it held is unknown. */
function readMemoFile(memoFile: string): { entries: Record<string, MemoEntry>; unreadable: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(memoFilePath(memoFile), "utf8");
  } catch (err) {
    return { entries: {}, unreadable: (err as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { entries: parsed, unreadable: false };
  } catch {}
  return { entries: {}, unreadable: true };
}

/** The profile this machine's memo holds for a conversation: a profile, null for none, undefined when the memo says nothing. Reads only. */
export function memoProfileOf(memoFile: string, conversationId: string): ProfileChoice | null | undefined {
  return choiceOf(readMemoFile(memoFile).entries[conversationId]);
}

/** What a held (sync-only) server's row carries for a client this machine holds no record of: the row may not
 *  name a profile for this machine, and "none" would start the resume on the machine's own login. */
export const profileUnknownIn = (row: { profile_unknown?: unknown }, client: "claude" | "codex" | "opencode"): boolean =>
  Array.isArray(row.profile_unknown) && row.profile_unknown.includes(client);

export interface ProfileAnswers<Row> {
  /** Every answer, from a row read or from the profile a start_session or
   *  resume carries, goes through here. */
  record(server: ProfileServer<Row>, conversationId: string, answer: ProfileChoice | null): void;
  /** The profile a conversation runs under, or null. `known` is a row a caller
   *  already read: null when the server has none, undefined (or left out) when
   *  it could not be read, which asks again. `recorded` is the answer this
   *  machine's own record of the conversation's thread holds (a profile, or null
   *  for none: a record that holds no profile, as every record from before
   *  profiles does). A recorded profile answers without a server read. A recorded
   *  none answers too when the memo agrees it is none. Otherwise the row is read,
   *  and a failed read falls back to the memo, then to the record's none (a
   *  record that predates profiles never ran one), and with neither throws. */
  conversationProfile(server: ProfileServer<Row>, conversationId: string | undefined, known?: Row | null, recorded?: ProfileChoice | null): Promise<ProfileChoice | null>;
}

export function createProfileAnswers<Row>(opts: {
  memoFile: string;
  /** The profile a server row holds, null for none, or undefined when the row cannot say (profileUnknownIn). */
  fromRow(row: Row): ProfileChoice | null | undefined;
  /** Thrown when the server cannot be read and this machine has no record. */
  lookupError(): Error;
}): ProfileAnswers<Row> {
  const readMemo = (): { entries: Record<string, MemoEntry>; unreadable: boolean } => readMemoFile(opts.memoFile);
  const memoPath = (): string => memoFilePath(opts.memoFile);

  /** Written only when the entry changes, so a steady state writes nothing. A
   *  memo that is unreadable is not written over: what it held is unknown, and
   *  a rewrite would turn that into "no profile". */
  const remember = (conversationId: string, choice: ProfileChoice | null): void => {
    const { entries: memo, unreadable } = readMemo();
    if (unreadable) return;
    const { [conversationId]: old, ...rest } = memo;
    const now = Date.now();
    const next: MemoEntry = choice && { id: choice.id, ...(choice.model ? { model: choice.model } : {}), at: now };
    const stamped = typeof old?.at === "number" ? old.at : undefined;
    if (old !== undefined && JSON.stringify(choiceOf(old)) === JSON.stringify(choiceOf(next)) && (old === null || (stamped !== undefined && now - stamped < MEMO_TOUCH_MS))) return;
    // A profile answer from before answers were stamped counts from now. One nothing has confirmed for 90 days goes
    // (the conversation is gone or long idle: its next launch reads the row), then only the newest 500 answers stay.
    const all = [...Object.entries(rest), [conversationId, next] as const]
      .map(([id, entry]): [string, MemoEntry] => [id, entry && typeof entry.at !== "number" ? { ...entry, at: now } : entry])
      .filter(([, entry]) => !entry || now - (entry.at as number) < MEMO_MAX_AGE_MS);
    const entries = all.slice(-MEMO_LIMIT);
    fs.mkdirSync(defaultConfigDir(), { recursive: true });
    atomicWriteFile(memoPath(), JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
  };

  // A conversation can gain or lose a profile after it launches (the
  // new-session picker reconfigures a blank session) and a command that told
  // this machine can expire or go to another machine, so the memo and
  // `unprofiled` (none, in process) can be stale. They answer only when the
  // server row cannot be read, or, for none, when the thread record also holds
  // none (see conversationProfile).
  const unprofiled = new WeakMap<object, Set<string>>();

  const record: ProfileAnswers<Row>["record"] = (server, conversationId, answer) => {
    remember(conversationId, answer);
    if (!server) return;
    const none = unprofiled.get(server) ?? new Set<string>();
    if (answer) none.delete(conversationId);
    else none.add(conversationId);
    unprofiled.set(server, none);
  };

  const conversationProfile: ProfileAnswers<Row>["conversationProfile"] = async (server, conversationId, known, recorded) => {
    if (!conversationId) return null;
    if (known === undefined && recorded) return recorded;
    const { entries } = readMemo();
    const memo = choiceOf(entries[conversationId]);
    // The record and the last answer agree on none: no read. Sound only because a Codex conversation's
    // codex_profile never changes after the conversation is created (no mutation patches it, reconfigureSession
    // takes none, a fork is a new row). The Claude path, whose profile can change, passes no record and never
    // takes this shortcut.
    if (known === undefined && recorded === null && memo === null) return null;
    let row: Row | null = known ?? null;
    let failed = false;
    if (known === undefined && server?.getProjectInfo) {
      try {
        row = await server.getProjectInfo(conversationId, { strict: true });
      } catch {
        failed = true;
      }
    }
    const answer = row ? opts.fromRow(row) : null;
    // A row that cannot say (a held server's row for a conversation this machine has no record of) is as good as a
    // failed read: it never becomes "none", and it writes nothing.
    if (!row || answer === undefined) {
      if (!row && !failed) return memo ?? null;
      if (server && unprofiled.get(server)?.has(conversationId)) return null;
      if (memo !== undefined) return memo;
      if (recorded === null) return null; // a thread that predates profiles started on the machine's login
      throw opts.lookupError();
    }
    record(server, conversationId, answer);
    return answer;
  };

  return { record, conversationProfile };
}

// ---------------------------------------------------------------------------
// Inventory reporter
// ---------------------------------------------------------------------------

// The heartbeat side of a machine-local profile inventory: a cached report
// recollected in the background when stale, attached to a beat when it changed
// or when the server has not been sent it for the resend floor, and marked sent
// once a beat is accepted. One shape for every client's profile report.

// Only a few small files are read, so a new profile shows up in minutes.
const REFRESH_MS = 5 * 60 * 1000;
// The liveness floor: a server upgraded after it acked a report it ignored
// gets it within the hour. An unchanged resend writes nothing there.
const RESEND_MS = 60 * 60 * 1000;

export interface InventoryReporter<T extends { hash: string }> {
  /** Recollect in the background when the cache is stale. A result rides the
   *  next heartbeat. The returned promise never rejects; only tests wait for it. */
  ensureFresh(): Promise<void>;
  /** The report to attach to this beat: a changed one, or the last one again
   *  once the server has not been sent it for the resend floor. */
  pending(): T | undefined;
  /** The last report collected whether or not it was sent, for a server that keeps its own record of what it was sent. */
  current(): T | undefined;
  markSent(hash: string): void;
  /** Tests only: forget both the collected report and its delivery marker. */
  reset(): void;
}

export function createInventoryReporter<T extends { hash: string }>(collect: () => Promise<T>): InventoryReporter<T> {
  let cached: T | null = null;
  let lastCollectedAt = 0;
  let lastSentHash: string | null = null;
  let lastSentAt = 0;
  let inFlight: Promise<void> | null = null;
  return {
    ensureFresh() {
      if (inFlight) return inFlight;
      if (Date.now() - lastCollectedAt < REFRESH_MS) return Promise.resolve();
      inFlight = collect()
        .then((inventory) => {
          cached = inventory;
        })
        // A local read failure retries after the normal refresh interval.
        .catch(() => {})
        .finally(() => {
          lastCollectedAt = Date.now();
          inFlight = null;
        });
      return inFlight;
    },
    pending() {
      if (!cached) return undefined;
      return cached.hash !== lastSentHash || Date.now() - lastSentAt >= RESEND_MS ? cached : undefined;
    },
    current: () => cached ?? undefined,
    markSent(hash) {
      lastSentHash = hash;
      lastSentAt = Date.now();
    },
    reset() {
      cached = null;
      lastCollectedAt = 0;
      lastSentHash = null;
      lastSentAt = 0;
      inFlight = null;
    },
  };
}
