import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { withoutDeliveryId } from "@codecast/shared/contracts";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import { isTmuxSessionMissingError } from "./tmux.js";

// `sessionId`: the session the delivery is for. The late-answer check reads that session's transcript, and it wins over the
// pane's own stamp, which nothing updates after `/clear` (lateAnswer.ts). Not part of a receipt's identity.
export type TmuxDeliveryIdentity = { messageId: string; conversationId: string; sessionId?: string };
export type TmuxPasteReceipt = TmuxDeliveryIdentity & {
  generation: string;
  payloadHash: string;
  phase: "paste" | "submit" | "verified";
  pasteAt: number;
  terminalExited?: number;
  /** Writes of this payload into a pane so far, this one included. */
  writes?: number;
};

export class TmuxDeliveryUncertainError extends Error {
  // What the held message shows its sender, and the pane rows it was decided
  // on, when the cause is something the person can see and clear.
  readonly holdReason?: string;
  readonly screen?: string;
  /** Message of the failure this wraps, unprefixed, so the pane-rebuild count can still classify it. */
  readonly wrappedMessage?: string;
  constructor(reason: string, hold?: { holdReason: string; screen?: string }, wrappedMessage?: string) {
    super(`INJECT_UNVERIFIED: ${reason}; preserving the original terminal write`);
    this.holdReason = hold?.holdReason;
    this.screen = hold?.screen;
    this.wrappedMessage = wrappedMessage;
  }
}

// The pane is owned by a write that is still waiting on the agent (an earlier
// message's receipt, or this message's own unacknowledged submit): every
// message to that pane is refused until the agent takes it. A condition of the
// conversation, not of one message, so the daemon holds the conversation and
// re-drives when the turn settles. Retrying each message on a 5 s timer instead
// cost two full pending_messages writes per message every ~6.5 s: 30 messages
// behind one busy pane, 288k cycles in 3.5 days on one daemon (ct-101300).
export class TmuxPaneHeldError extends TmuxDeliveryUncertainError {}

// How many times one message may be written into a pane before the daemon
// stops and says so. Every write past the first is a re-write after a receipt
// settled with no echo, or into a pane that replaced the one written to. The
// re-write exists for a paste lost to the terminal; it is wrong for a payload
// that reached the agent and came back changed. A trigger prompt typed into
// jx7b88a on 2026-10-05 lost six bytes to tmux's parser on every write, so the
// transcript never matched the payload, and the daemon typed it five times in
// 100 minutes: the agent ran the same message five times. Three writes cover
// one lost paste and one replaced pane; a fourth is a loop.
export const TMUX_PASTE_WRITE_CAP = 3;

/** The cap above is spent: the message is failed, loudly, never re-written. */
export class TmuxDeliveryExhaustedError extends Error {
  /** submitted: whether any of those writes got an Enter. None did means the agent never had it. */
  constructor(readonly messageId: string, readonly writes: number, readonly submitted = true) {
    super(`INJECT_EXHAUSTED: written into the pane ${writes} times and never acknowledged; not writing it again`);
  }
}

export class TmuxDeliveryJournal {
  private readonly db: Database;

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file, { create: true, strict: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tmux_pastes (
        messageId TEXT PRIMARY KEY, conversationId TEXT NOT NULL,
        generation TEXT NOT NULL, payloadHash TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('paste','submit','verified')), pasteAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS tmux_paste_pending ON tmux_pastes(generation) WHERE phase != 'verified';
      CREATE TABLE IF NOT EXISTS tmux_paste_failures (messageId TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS tmux_paste_writes (messageId TEXT PRIMARY KEY, writes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tmux_paste_submits (messageId TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS tmux_retry_honored (messageId TEXT PRIMARY KEY, retriedAt INTEGER NOT NULL);`);
  }

  get(messageId: string): TmuxPasteReceipt | null {
    return this.db.query<TmuxPasteReceipt, [string]>("SELECT *, EXISTS(SELECT 1 FROM tmux_paste_failures f WHERE f.messageId = p.messageId) AS terminalExited, (SELECT writes FROM tmux_paste_writes w WHERE w.messageId = p.messageId) AS writes FROM tmux_pastes p WHERE messageId = ?").get(messageId);
  }

  /** Writes of this message into a pane so far: a receipt's history survives its release. */
  writesOf(messageId: string): number {
    return this.db.query<{ writes: number }, [string]>("SELECT writes FROM tmux_paste_writes WHERE messageId = ?").get(messageId)?.writes ?? 0;
  }

  /** Whether any write of this message got an Enter: only a submitted write can have reached the agent. */
  submittedOnce(messageId: string): boolean {
    return !!this.db.query("SELECT 1 FROM tmux_paste_submits WHERE messageId = ?").get(messageId);
  }

  pending(generation: string): TmuxPasteReceipt | null {
    return this.db.query<TmuxPasteReceipt, [string]>("SELECT * FROM tmux_pastes WHERE generation = ? AND phase != 'verified'").get(generation);
  }

  /**
   * Opens the receipt for a write. `atPrompt` is the receipt for a payload an
   * earlier write already put at the prompt, which this attempt only submits:
   * nothing is written, so it neither counts toward the cap nor is refused by
   * it. A starved agent drew the third write's text only after the daemon gave
   * up, and the cap then refused the Enter that would have sent it (jx70102,
   * 2026-11-11).
   */
  begin(identity: TmuxDeliveryIdentity, generation: string, payload: string, opts: { atPrompt?: boolean } = {}): { receipt: TmuxPasteReceipt; fresh: boolean } {
    // A daemon from before the delivery id typed this message without it; it is still the same payload.
    const payloadHash = createHash("sha256").update(withoutDeliveryId(payload)).digest("hex");
    return this.db.transaction(() => {
      const prior = this.get(identity.messageId);
      if (prior) {
        if (prior.payloadHash !== payloadHash || prior.conversationId !== identity.conversationId) {
          throw new TmuxDeliveryUncertainError("delivery identity changed after a paste");
        }
        if (prior.generation !== generation && prior.phase !== "verified") {
          throw new TmuxDeliveryUncertainError("the prior terminal write has not been reconciled");
        }
        if (prior.terminalExited && prior.phase !== "verified") throw new TmuxDeliveryUncertainError("the exited terminal must be replaced before retrying");
        return { receipt: prior, fresh: false };
      }
      if (this.pending(generation)) throw new TmuxPaneHeldError("an earlier message still owns the terminal input");
      let writes = this.writesOf(identity.messageId);
      if (!opts.atPrompt) {
        if (writes >= TMUX_PASTE_WRITE_CAP) throw new TmuxDeliveryExhaustedError(identity.messageId, writes, this.submittedOnce(identity.messageId));
        this.db.query("INSERT INTO tmux_paste_writes VALUES (?, 1) ON CONFLICT(messageId) DO UPDATE SET writes = writes + 1").run(identity.messageId);
        writes++;
      }
      const receipt: TmuxPasteReceipt = { ...identity, generation, payloadHash, phase: "paste", pasteAt: Date.now(), writes };
      this.db.query("INSERT INTO tmux_pastes VALUES (?, ?, ?, ?, ?, ?)")
        .run(receipt.messageId, receipt.conversationId, generation, payloadHash, receipt.phase, receipt.pasteAt);
      return { receipt, fresh: true };
    }).immediate();
  }

  advance(messageId: string, phase: "submit" | "verified"): void {
    this.db.query("UPDATE tmux_pastes SET phase = ? WHERE messageId = ? AND phase != 'verified'").run(phase, messageId);
    // A verified message spent nothing: its write history guards only the loop.
    if (phase === "verified") {
      this.db.query("DELETE FROM tmux_paste_writes WHERE messageId = ?").run(messageId);
      this.db.query("DELETE FROM tmux_paste_submits WHERE messageId = ?").run(messageId);
    } else this.db.query("INSERT OR IGNORE INTO tmux_paste_submits VALUES (?)").run(messageId);
  }

  abandonUnsubmitted(messageId: string): void {
    this.abandonWhere(messageId, "phase = 'paste' OR messageId IN (SELECT messageId FROM tmux_paste_failures)");
  }

  // The receipt settled and its payload provably never reached the agent: not
  // at the prompt, and no echo acknowledged it. Whatever phase it recorded,
  // including a verification the server never confirmed, a new write cannot
  // double it.
  release(messageId: string): void {
    this.abandonWhere(messageId, "1 = 1");
  }

  private abandonWhere(messageId: string, clause: string): void {
    this.db.transaction(() => {
      const result = this.db.query(`DELETE FROM tmux_pastes WHERE messageId = ? AND (${clause})`).run(messageId);
      if (result.changes) this.db.query("DELETE FROM tmux_paste_failures WHERE messageId = ?").run(messageId);
    }).immediate();
  }

  /** Whether this server `user_retried_at` stamp has already been honored (compared against stored server stamps, never local clocks). */
  hasHonoredRetry(messageId: string, retriedAt: number): boolean {
    const row = this.db.query<{ retriedAt: number }, [string]>("SELECT retriedAt FROM tmux_retry_honored WHERE messageId = ?").get(messageId);
    return row !== null && row.retriedAt >= retriedAt;
  }

  /** Record that a server `user_retried_at` stamp has been honored so repeated scans never re-release its receipt. */
  markRetryHonored(messageId: string, retriedAt: number): void {
    this.db.query("INSERT INTO tmux_retry_honored VALUES (?, ?) ON CONFLICT(messageId) DO UPDATE SET retriedAt = MAX(retriedAt, excluded.retriedAt)").run(messageId, retriedAt);
  }

  recordTerminalExit(messageId: string): void {
    this.db.query("INSERT OR IGNORE INTO tmux_paste_failures VALUES (?)").run(messageId);
  }

  close(): void { this.db.close(); }
}

let journal: TmuxDeliveryJournal | undefined;
export function tmuxDeliveryJournal(): TmuxDeliveryJournal {
  return journal ??= new TmuxDeliveryJournal(join(defaultConfigDir(), "tmux-delivery.sqlite"));
}

type TmuxQuery = (args: string[]) => Promise<{ stdout: string }>;

export type TmuxDeliveryPreparation = {
  journal: TmuxDeliveryJournal;
  generation: string;
  prior: TmuxPasteReceipt | null;
  // A verified receipt the server never acknowledged within the settle window.
  unacknowledged: boolean;
};

// How long a receipt waits for its message's transcript echo before the
// absence of that echo counts as evidence. A submitted message is acknowledged
// within seconds of reaching the agent; two minutes covers a loaded machine.
// Without this bound a paste lost to the terminal held its pane forever.
export const TMUX_RECEIPT_SETTLE_MS = 120_000;

export function receiptSettled(receipt: TmuxPasteReceipt, settleMs = TMUX_RECEIPT_SETTLE_MS, now = Date.now()): boolean {
  return now - receipt.pasteAt >= settleMs;
}

// A receipt stops guarding its pane once nobody will ever deliver its message
// again: delivered, cancelled by a person, or deleted along with its session.
// A cancelled owner never retries, so treating only delivery as final left
// every later message refused the pane.
export async function pendingMessageFinished(
  lookup: { getPendingMessageStatus(messageId: string): Promise<string> },
  messageId: string,
): Promise<boolean> {
  const outcome = await pendingMessageOutcome(lookup, messageId);
  return outcome === "delivered" || outcome === "cancelled";
}

/**
 * Where a queued message ends up: delivered (or deleted with its session),
 * cancelled by a person, stalled (failed or undeliverable: the server puts it
 * back only once its session is up and idle again), or open (pending,
 * injected).
 */
export type PendingMessageOutcome = "delivered" | "cancelled" | "stalled" | "open";

/** A queued message's outcome. Throws when the lookup itself failed. */
export async function pendingMessageOutcome(
  lookup: { getPendingMessageStatus(messageId: string): Promise<string> },
  messageId: string,
): Promise<PendingMessageOutcome> {
  try {
    const status = await lookup.getPendingMessageStatus(messageId);
    if (status === "failed" || status === "undeliverable") return "stalled";
    return status === "delivered" ? "delivered" : status === "cancelled" ? "cancelled" : "open";
  } catch (error) {
    if (/Message not found/.test(String(error))) return "delivered";
    throw error;
  }
}

// null for a dead pane: tmux 3.8 blanks #{pane_pid} once the pane's process
// exits, so a dead pane has no generation to compare.
async function generationFor(target: string, exec: TmuxQuery, server: string[] = []): Promise<string | null> {
  const { stdout } = await exec([...server, "display-message", "-p", "-t", target, "#{pid}|#{socket_path}|#{pane_id}|#{pane_pid}|#{session_created}|#{pane_dead}"]);
  const parts = stdout.trim().split("|");
  if (parts[5] === "1") return null;
  const identity = parts.slice(0, 5);
  if (parts.length !== 6 || !identity.every(Boolean) || !/^%\d+$/.test(identity[2])) {
    throw new TmuxDeliveryUncertainError("terminal identity could not be verified");
  }
  return JSON.stringify(identity);
}

export async function prepareTmuxDelivery(
  target: string,
  identity: TmuxDeliveryIdentity,
  exec: TmuxQuery,
  isDelivered: (messageId: string) => Promise<boolean>,
  journal?: TmuxDeliveryJournal,
  opts?: { settleMs?: number; submitSpent?: () => Promise<boolean> },
): Promise<TmuxDeliveryPreparation> {
  try {
    return await prepareDelivery(target, identity, exec, isDelivered, journal ?? tmuxDeliveryJournal(), opts?.settleMs, opts?.submitSpent);
  } catch (error) {
    if (error instanceof TmuxDeliveryUncertainError) throw error;
    throw new TmuxDeliveryUncertainError(`receipt reconciliation failed: ${String(error)}`);
  }
}

async function prepareDelivery(
  target: string,
  identity: TmuxDeliveryIdentity,
  exec: TmuxQuery,
  isDelivered: (messageId: string) => Promise<boolean>,
  journal: TmuxDeliveryJournal,
  settleMs?: number,
  submitSpent?: () => Promise<boolean>,
): Promise<TmuxDeliveryPreparation> {
  const generation = await generationFor(target, exec);
  if (generation === null) throw new TmuxDeliveryUncertainError("the exited terminal must be replaced before retrying");
  const pending = journal.pending(generation);
  if (pending && pending.messageId !== identity.messageId) {
    if (await isDelivered(pending.messageId)) journal.advance(pending.messageId, "verified");
    // A paste that settled unacknowledged never had Enter pressed on it, so
    // nothing of it can still submit. Its own message may have stopped
    // retrying, and holding the pane for it refused every later message
    // (2026-09-14). The next write drains whatever residue it left.
    else if (pending.phase === "paste" && receiptSettled(pending, settleMs)) journal.release(pending.messageId);
    // A settled submit whose Enter an idle agent has since taken: the prompt
    // is empty and the agent is reading its terminal, so none of the earlier
    // payload is left to submit or to merge with the next one. Its echo can
    // still fail to match (a starved agent drew two sends into one turn), and
    // holding the pane for it refused every later message for hours
    // (jx742pa, 2026-11-11). Its own row stays with the server's healer.
    else if (pending.phase === "submit" && receiptSettled(pending, settleMs) && await submitSpent?.()) journal.release(pending.messageId);
    else throw new TmuxPaneHeldError("an earlier message still owns the terminal input");
  }
  let prior = journal.get(identity.messageId);
  let unacknowledged = false;
  if (prior && prior.phase !== "verified" && await isDelivered(identity.messageId)) {
    journal.advance(identity.messageId, "verified");
    prior = journal.get(identity.messageId);
  } else if (prior?.phase === "verified" && receiptSettled(prior, settleMs)) {
    // The local verifier saw evidence of a turn, but an agent that took the
    // message would have echoed it by now. The caller decides from the pane.
    unacknowledged = !(await isDelivered(identity.messageId));
  }
  // A submit into a pane that is gone replays only after the echo window: the
  // agent that took it would have written it to its transcript by then.
  const settled = !!prior && receiptSettled(prior, settleMs);
  if (prior && prior.generation !== generation && (prior.phase === "paste" || prior.terminalExited || settled)) {
    const oldParts: string[] = JSON.parse(prior.generation);
    const newParts: string[] = JSON.parse(generation);
    const sameServer = oldParts[1] === newParts[1];
    let oldPaneGone = !!prior.terminalExited || (sameServer && oldParts[0] !== newParts[0]);
    if (!oldPaneGone) {
      // Pane ids are numbered per server, so the old pane is looked up on the
      // socket it lived on: a session that moved to its own server left it on
      // the shared one, which may since have gone.
      const oldServer = ["-S", oldParts[1]];
      const { stdout } = await exec([...oldServer, "list-panes", "-a", "-F", "#{pane_id}"]).catch((error) => {
        if (!sameServer && isTmuxSessionMissingError(error)) return { stdout: "" };
        throw error;
      });
      const panes = stdout.trim().split("\n");
      if (sameServer && !panes.includes(newParts[2])) throw new TmuxDeliveryUncertainError("terminal inventory could not be verified");
      oldPaneGone = !panes.includes(oldParts[2]) || await generationFor(oldParts[2], exec, oldServer) !== prior.generation;
    }
    // A settled paste never had Enter pressed on it, so nothing of it can still
    // submit from the old pane, even one that lives on: a conversation switched
    // from Codex to Claude kept its Codex terminal, and its message was held for
    // it without end (jx75h5f, 2027-01-02).
    if (oldPaneGone || (settled && prior.phase === "paste")) {
      if (settled) journal.release(identity.messageId);
      else journal.abandonUnsubmitted(identity.messageId);
      prior = null;
    }
  }
  // A verification vouches only for the pane it was made in. The same message
  // coming round again for a different pane means that pane was torn down and
  // the server put back what it held (switch_account's recycle, kill_session),
  // and its agent can die before writing the turn. Taking the receipt as
  // delivery here reported a "continue" injected that never reached the
  // resumed session (b5790d19, 2026-11-23). Inside the echo window it holds
  // like a submit; once settled the caller reads the transcript and the old
  // pane's receipt is released above, so the message is written again.
  if (prior?.phase === "verified" && prior.generation !== generation && !settled && !(await isDelivered(identity.messageId))) {
    throw new TmuxDeliveryUncertainError("the earlier write was verified in a pane that has since been replaced, and its echo window is still open");
  }
  return { journal, generation, prior, unacknowledged };
}
