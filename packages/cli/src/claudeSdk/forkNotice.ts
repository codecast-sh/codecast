// What a fork says in its conversation when it did not open as asked, once it runs.
//
// A fork of a session pinned to a saved Claude account keeps the pin when the same person forks
// on the same machine: the server puts it on the fork's row and the resume reads it like any pin
// (conversations.forkFromMessage). Where it cannot be carried, the fork opens on this machine's
// own account, and the person is told instead of finding out from a limit:
//   "elsewhere"  the server did not carry the pin (it may name another machine, or none is known):
//                the original is pinned to the account `fork_account_name`, this fork is not. A
//                name is a name on one machine, so it pins nothing here, even when this machine has
//                an account of that name; the notice says which, and the person decides;
//   "kept"       the pin came along, but this machine cannot launch it (signed out, or gone).
// Only a pin a person chose is worth a word: one the machine chose is the machine's own account
// either way. A teammate's fork gets no `fork_account` at all, and so no notice and no account name.
//
// A fork that was to open in an Agent SDK host and opens in tmux says why, as a manual switch does.
//
// The word is a line in the conversation, never an error on the session: a system row, subtype
// "informational" (shared/contracts/sessionNotice), which both apps draw in the thread. It is no
// session_error, which marks a healthy session failed ("needs you", out of hibernation) until the
// next registration. It has a fixed uuid per fork, so a retry or a restart writes it once.
//
// A fork whose resume a kill ended is not brought back by the command's own repair step: the
// resume is told to count as cancelled (resumeOrRepair skips the repair of a cancelled one).
//
// Everything is written once the fork's resume has returned. A fork says what it has to once.

import { forkNoticeUuid, switchNoticeUuid } from "@codecast/shared/contracts/sessionNotice";
import type { SyncService } from "../syncService.js";

const NOTE_MS = 10 * 60_000;

interface Pending { account?: "kept" | "elsewhere"; name?: string; fallback?: string; at: number }
const pending = new Map<string, Pending>();
// Forks that were told (or had nothing to be told) in this process: the resume the server sends when its copy completes names the fork again.
const told = new Set<string>();

const fresh = (c: string, now: number): Pending => {
  const have = pending.get(c);
  const p = have && now - have.at < NOTE_MS ? have : { at: now };
  pending.set(c, p);
  return p;
};

// Conversations a fork command named in this process, with when.
const forks = new Map<string, number>();
const FORK_KNOWN_MS = 60 * 60_000;

/** The fork a command asks for, as the batch of commands sees it: what it says of the account. */
export function noteForkAccount(command: { command?: string; args?: string }, now = Date.now()): void {
  if ((command.command !== "fork_session" && command.command !== "resume_session") || !command.args) return;
  let args: Record<string, unknown>;
  try { args = JSON.parse(command.args); } catch { return; }
  const conversationId = args?.conversation_id;
  if (args?.fork !== true || typeof conversationId !== "string" || !conversationId) return;
  for (const [c, at] of forks) if (now - at >= FORK_KNOWN_MS) forks.delete(c);
  forks.set(conversationId, now);
  if (told.has(conversationId)) return;
  if (args.fork_account === "kept" || args.fork_account === "elsewhere") {
    const p = fresh(conversationId, now);
    p.account = args.fork_account;
    if (typeof args.fork_account_name === "string" && args.fork_account_name) p.name = args.fork_account_name;
  }
}

/** A fork that was to open in an SDK host opens in tmux: the reason, for the session. A start that works clears it. */
export function noteForkFallback(conversationId: string, reason: string | undefined, now = Date.now()): void {
  if (told.has(conversationId)) return;
  if (reason) fresh(conversationId, now).fallback = reason;
  else if (pending.get(conversationId)?.fallback) delete pending.get(conversationId)!.fallback;
}

export interface ForkNoticeDeps {
  server: Pick<SyncService, "pinForResume" | "addMessages"> | null | undefined;
  /** Why the saved account cannot launch on this machine, or null. Default: ccAccounts.pinnedAccountProblem. */
  problem?: (account: string) => string | null;
  log: (line: string) => void;
}

/** Put one line in the conversation: a system row, subtype "informational", under a fixed uuid (a second write of it is no second row). */
export async function sayInConversation(server: Pick<SyncService, "addMessages"> | null | undefined, conversationId: string, messageUuid: string, text: string, log: (line: string) => void = () => {}): Promise<void> {
  try {
    await server?.addMessages({ conversationId, messages: [{ messageUuid, role: "system", subtype: "informational", content: text, timestamp: Date.now() }] });
  } catch (err) {
    log(`[fork-notice] could not write the notice: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A manual switch to the Agent SDK fell back to the terminal: the reason, as a line in the conversation. */
export function sayBackendFallback(server: Pick<SyncService, "addMessages"> | null | undefined, conversationId: string, reason: string, log?: (line: string) => void, now = Date.now()): Promise<void> {
  return sayInConversation(server, conversationId, switchNoticeUuid(conversationId, now), `${FALLBACK_NOTICE}${reason}`, log);
}

const FALLBACK_NOTICE = "Could not start the direct connection, so this session runs in the terminal: ";

/**
 * The fork's resume came back: say on the session what the fork could not keep. Returns `resumed`
 * untouched, so it chains onto the resume. A resume that did not run says nothing and keeps what
 * it has noted for the one that does.
 */
export async function sayForkNotices(resumed: boolean, conversationId: string | undefined, d: ForkNoticeDeps, now = Date.now()): Promise<boolean> {
  const p = resumed && conversationId ? pending.get(conversationId) : undefined;
  if (!p || !conversationId) return resumed;
  pending.delete(conversationId);
  if (now - p.at >= NOTE_MS) return resumed;
  told.add(conversationId);
  const lines: string[] = [];
  if (p.fallback) lines.push(`${FALLBACK_NOTICE}${p.fallback}`);
  try {
    if (p.account === "elsewhere") {
      const problem = p.name ? (d.problem ?? (await import("../ccAccounts.js")).pinnedAccountProblem)(p.name) : "unknown";
      lines.push(`The original session is pinned to ${p.name ? `the Claude account "${p.name}"` : "a Claude account"}${p.name && problem === null ? ", which this machine has under that name" : ""}. This fork runs on this machine's default account.`);
    } else if (p.account === "kept") {
      const pin = await d.server?.pinForResume(conversationId);
      const problem = pin?.cc_account && !pin.cc_account_auto ? (d.problem ?? (await import("../ccAccounts.js")).pinnedAccountProblem)(pin.cc_account) : null;
      if (problem) lines.push(`This fork runs on this machine's default Claude account: ${problem}`);
    }
  } catch (err) {
    d.log(`[fork-notice] account check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (lines.length) await sayInConversation(d.server, conversationId, forkNoticeUuid(conversationId), lines.join(" "), d.log);
  return resumed;
}

export interface ForkResumeEnd extends ForkNoticeDeps {
  /** A kill ended this resume: its tracking is gone and no other resume of the session started or ended since it began. A resume a newer one replaced is not killed. */
  killed: () => boolean;
  /** Count the resume as cancelled, so the command's repair step does not start it again. */
  ended: () => void;
}

/**
 * What a fork's resume leaves behind when it returns: a resume a kill ended is cancelled (the fork
 * stays killed), and what the fork could not keep is said on the session. Returns `resumed`.
 */
export async function afterForkResume(resumed: boolean, conversationId: string | undefined, d: ForkResumeEnd, now = Date.now()): Promise<boolean> {
  if (!resumed && conversationId && forks.has(conversationId) && d.killed()) d.ended();
  return sayForkNotices(resumed, conversationId, d, now);
}

/** For tests: forget everything. */
export function resetForkNotices(): void {
  pending.clear();
  told.clear();
  forks.clear();
}
