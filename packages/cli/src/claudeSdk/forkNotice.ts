// What a fork says in its conversation when it did not open as asked, once it runs.
//
// A fork of a session pinned to a saved Claude account keeps the pin when the same person forks
// on the same machine: the server puts it on the fork's row and the resume reads it like any pin
// (conversations.forkFromMessage). Where it cannot be carried, the fork opens on this machine's
// own account, and the person is told instead of finding out from a limit:
//   "elsewhere"  the server did not carry the pin (it may name another machine, or none is known):
//                the original is pinned to an account, this fork is not. A name is a name on one
//                machine, so it pins nothing here;
//   "kept"       the pin came along, but this machine cannot launch it (signed out, or gone).
// Only a pin a person chose is worth a word: one the machine chose is the machine's own account
// either way. A teammate's fork gets no `fork_account` at all, and so no notice.
//
// The line is a FIXED text, with no account name, address or list of saved accounts: everyone who
// can read the fork reads it, a teammate and a share-link reader included, and the row itself keeps
// the account from them (readsSessionAccount, SHARE_HIDDEN_CONVERSATION_FIELDS). The detail (which
// account, which are saved) goes to this machine's log only.
//
// A fork that was to open in an Agent SDK host and opens in tmux says why, as a manual switch does.
//
// The word is a line in the conversation, never an error on the session: a system row, subtype
// "informational" (shared/contracts/sessionNotice), which both apps draw in the thread. It is no
// session_error, which marks a healthy session failed ("needs you", out of hibernation) until the
// next registration. It has a fixed uuid per fork, so a retry or a restart writes it once.
//
// Everything is written once the fork's resume has returned. A fork says what it has to once.

import { forkNoticeUuid, switchNoticeUuid } from "@codecast/shared/contracts/sessionNotice";
import type { SyncService } from "../syncService.js";

const NOTE_MS = 10 * 60_000;

interface Pending { account?: "kept" | "elsewhere"; fallback?: string; at: number }
const pending = new Map<string, Pending>();
// Forks that were told (or had nothing to be told) in this process: the resume the server sends when its copy completes names the fork again.
const told = new Set<string>();

const fresh = (c: string, now: number): Pending => {
  const have = pending.get(c);
  const p = have && now - have.at < NOTE_MS ? have : { at: now };
  pending.set(c, p);
  return p;
};

/** The fork a command asks for, as the batch of commands sees it: what it says of the account. */
export function noteForkAccount(command: { command?: string; args?: string }, now = Date.now()): void {
  if ((command.command !== "fork_session" && command.command !== "resume_session") || !command.args) return;
  let args: Record<string, unknown>;
  try { args = JSON.parse(command.args); } catch { return; }
  const conversationId = args?.conversation_id;
  if (args?.fork !== true || typeof conversationId !== "string" || !conversationId) return;
  if (told.has(conversationId)) return;
  if (args.fork_account === "kept" || args.fork_account === "elsewhere") {
    const p = fresh(conversationId, now);
    p.account = args.fork_account;
  }
}

/** A fork that was to open in an SDK host opens in tmux: the reason, for this machine's log. A start that works clears it. */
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

/** A manual switch to the Agent SDK fell back to the terminal: a fixed line in the conversation. The reason (an error text can name a path or an account) goes to the log, and to the person who pressed the switch in the command's result. */
export function sayBackendFallback(server: Pick<SyncService, "addMessages"> | null | undefined, conversationId: string, reason: string, log: (line: string) => void = () => {}, now = Date.now()): Promise<void> {
  log(`[fork-notice] ${conversationId.slice(0, 12)} switch fell back to the terminal: ${reason}`);
  return sayInConversation(server, conversationId, switchNoticeUuid(conversationId, now), FALLBACK_NOTICE, log);
}

// The texts name no account, address or machine. Each says what happened and what it runs on now.
export const FALLBACK_NOTICE = "Could not start the direct connection, so this session runs in the terminal. To try again, change Runs in from the session menu.";
export const ELSEWHERE_NOTICE = "The original session is pinned to a Claude account. This fork runs on this machine's default account.";
export const KEPT_NOTICE = "This fork's Claude account is not available on this machine, so it runs on this machine's default account.";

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
  if (p.fallback) {
    d.log(`[fork-notice] ${conversationId.slice(0, 12)} opened in the terminal: ${p.fallback}`);
    lines.push(FALLBACK_NOTICE);
  }
  try {
    if (p.account === "elsewhere") {
      d.log(`[fork-notice] ${conversationId.slice(0, 12)} runs on this machine's default account: the original's pin was not carried (another machine, or none known)`);
      lines.push(ELSEWHERE_NOTICE);
    } else if (p.account === "kept") {
      const pin = await d.server?.pinForResume(conversationId);
      const problem = pin?.cc_account && !pin.cc_account_auto ? (d.problem ?? (await import("../ccAccounts.js")).pinnedAccountProblem)(pin.cc_account) : null;
      if (problem) {
        d.log(`[fork-notice] ${conversationId.slice(0, 12)} runs on this machine's default account: ${problem}`);
        lines.push(KEPT_NOTICE);
      }
    }
  } catch (err) {
    d.log(`[fork-notice] account check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (lines.length) await sayInConversation(d.server, conversationId, forkNoticeUuid(conversationId), lines.join(" "), d.log);
  return resumed;
}

/** For tests: forget everything. */
export function resetForkNotices(): void {
  pending.clear();
  told.clear();
}
