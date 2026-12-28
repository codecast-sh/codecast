import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFile } from "./atomicWrite.js";

/** A map that calls `changed` after each write. */
export class LedgerMap<V> extends Map<string, V> {
  changed?: () => void;
  override set(key: string, value: V): this {
    super.set(key, value);
    this.changed?.();
    return this;
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had) this.changed?.();
    return had;
  }
}

// Last synthetic-prompt uuid emitted per session. The heartbeat clears the pending
// guard whenever the pane momentarily stops showing a menu, so a resumed session that
// re-renders the same blocking menu would otherwise re-emit (and re-surface, since the
// card carries timestamp:now) the identical prompt over and over. Suppress that here;
// it's cleared on answer delivery so a genuine re-ask of the same question re-emits.
export const lastEmittedSyntheticPrompt = new LedgerMap<string>();
// When a session's open card was first seen without its menu on screen.
const syntheticPromptGoneAt = new Map<string, number>();
// Synthetic prompts we have CLOSED (synced a tool_result for), keyed by the base
// content-deterministic uuid, valued by how many times. A TUI menu (a /model
// confirmation, a trust dialog) has no JSONL counterpart, so nothing ever writes
// a tool_result for its scraped card — without an explicit close the card stays
// an open, answerable AskUserQuestion in the conversation forever, and clicking
// it fires keys into whatever the pane shows NOW (this is how a stale /model
// card opened a Shell-details overlay and wedged delivery, 2026-08-21). The
// count also disambiguates a re-emit: the same menu re-detected after a close
// must mint a fresh uuid, or the new card would be born answered by the old
// tool_result.
export const closedSyntheticPrompts = new LedgerMap<number>();

// The uuid to emit for a freshly detected menu: content-deterministic, but a
// menu already closed once (tool_result synced) mints a suffixed id — the
// upsert would otherwise revive the old row, whose tool_result makes the new
// card render pre-answered. Racing callers agree on the suffix because the
// count only moves on a close.
export function nextSyntheticPromptUuid(baseUuid: string): string {
  const closedCount = closedSyntheticPrompts.get(baseUuid) ?? 0;
  return closedCount > 0 ? `${baseUuid}-r${closedCount}` : baseUuid;
}

/** What a prompt check saw on the terminal: the menu this session's card is
 *  for, the agent's own question (its card comes from the transcript), another
 *  prompt that gets no card, a screen with no prompt, or no reading at all. */
export type PromptSeen = "card" | "question" | "other" | "none" | "unread";

/** Closes a card left open by an earlier daemon, or by a close that failed,
 *  once the screen was read twice, 90 s apart, with no prompt on it. A screen
 *  that could not be read says nothing either way. Behind the agent's own
 *  question the card is only forgotten: the question's message ended it, and a
 *  close now would be newer than the question and read as its answer. */
export async function retireGonePrompt(sessionId: string, seen: PromptSeen, now: number, close: () => Promise<void>): Promise<void> {
  if (seen === "unread") return;
  const open = !!lastEmittedSyntheticPrompt.get(sessionId)?.startsWith("interactive-prompt-");
  if (seen !== "none" || !open) {
    syntheticPromptGoneAt.delete(sessionId);
    if (seen === "question" && open) lastEmittedSyntheticPrompt.delete(sessionId);
    return;
  }
  const goneAt = syntheticPromptGoneAt.get(sessionId);
  if (goneAt === undefined) syntheticPromptGoneAt.set(sessionId, now);
  else if (now - goneAt > 90_000) {
    syntheticPromptGoneAt.delete(sessionId);
    await close();
  }
}

const KEEP = 1000;

/** Keeps the cards the daemon scraped off terminals across a restart: which
 *  one stands open per session, and how often each was closed. Without it a
 *  dialog closed while the daemon was down leaves its card open for good, and
 *  one shown again afterwards reuses the id of a card that is already
 *  answered. A file that will not read starts empty. */
export function keepSyntheticPrompts(file: string, open: LedgerMap<string>, closed: LedgerMap<number>, log: (line: string) => void): void {
  try {
    const kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    for (const [session, uuid] of kept.open ?? []) if (!open.has(session)) open.set(session, uuid);
    for (const [uuid, times] of kept.closed ?? []) if (!closed.has(uuid)) closed.set(uuid, times);
  } catch (err) {
    log(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const save = () => {
    try {
      atomicWriteFile(file, JSON.stringify({ open: [...open].slice(-KEEP), closed: [...closed].slice(-KEEP) }), { mode: 0o600 });
    } catch (err) {
      log(`Could not write ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  open.changed = save;
  closed.changed = save;
}
