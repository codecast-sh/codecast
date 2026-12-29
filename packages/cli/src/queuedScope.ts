// The sync scope for writes that wait in the retry queue (retryQueue.ts).
//
// A queued write names a conversation, not a folder, and it can wait on disk
// across a restart. So the folder its session was last judged by goes on the
// write when it is queued, and the rule is asked again when it is sent.
//
// A refused write is held here, on disk, until its folder syncs again. Most
// lines are in a transcript the next pass reads again, but not all: a line the
// daemon wrote itself is in no file, and the app server's rollouts are marked
// read to their end. Their live stream asks the rule as well. The server knows a line by its uuid, so one that comes
// both ways lands once.

import * as fs from "node:fs";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { growingUuids, type RetryOperation, type RetryQueue } from "./retryQueue.js";
import { transcriptScopeRefusal, wasLaunched } from "./syncScope.js";

export interface PassScope {
  folder: string | null;
  launched: boolean;
}

const KEEP = 5_000;
const passes = new Map<string, PassScope>();

/** What a session's transcript pass was judged by, kept for the writes it queues. */
export function notePassScope(sessionId: string, folder: string | null, launched: boolean): void {
  passes.delete(sessionId); // re-inserted last, so the oldest goes first
  passes.set(sessionId, { folder, launched });
  if (passes.size > KEEP) passes.delete(passes.keys().next().value!);
}

/** The scope a write of this session is queued with. `folder` is where it runs when no pass has read it. */
export const passScope = (sessionId: string | undefined, folder?: string): PassScope | undefined =>
  (sessionId ? passes.get(sessionId) : undefined) ?? (folder ? { folder, launched: false } : undefined);

type FolderOf = (conversationId: string) => Promise<string | null>;

/**
 * Why a queued write is not sent, or null when it is. One queued by an older
 * version carries no scope: a new conversation names its own folder, and
 * `folderOf` finds a conversation's, which then stays on the write. When
 * nothing says where it belongs it is sent, as before.
 */
export async function queuedScopeRefusal(op: Pick<RetryOperation, "params">, config: Config, folderOf: FolderOf): Promise<string | null> {
  const { scope, sessionId, conversationId, projectPath } = op.params as { scope?: PassScope; sessionId?: string; conversationId?: string; projectPath?: string };
  const folder = scope?.folder ?? projectPath ?? (conversationId ? await folderOf(conversationId) : null);
  if (!folder && !scope) return null;
  if (!scope) op.params = { ...op.params, scope: { folder, launched: false } satisfies PassScope }; // looked up once
  return transcriptScopeRefusal(folder, config, !!scope?.launched || wasLaunched(sessionId, conversationId));
}

let memo: { file: string; ops: RetryOperation[] } | null = null;

/** The held writes, oldest first. A file that cannot be read throws, so nothing is written over it. */
function held(): RetryOperation[] {
  const file = codecastPath("held-writes.json");
  if (memo?.file !== file) memo = { file, ops: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) as RetryOperation[] : [] };
  return memo.ops;
}

function keep(ops: RetryOperation[]): void {
  const file = codecastPath("held-writes.json");
  writeFileAtomic(file, JSON.stringify(ops), { sync: true });
  memo = { file, ops };
  clearTimeout(later);
  later = undefined;
}

const LATER_MS = 10_000;
let later: ReturnType<typeof setTimeout> | undefined;
let atExit = false;

/** Writes what `keepSoon` left for later. The file holds every held turn, pictures included, so a long turn does not write it for each item. */
export function flushHeldWrites(): void {
  if (!later || !memo) return;
  try {
    keep(memo.ops);
  } catch {
    later = undefined;
    keepSoon(memo.ops);
  }
}

/** Held from now on, on disk within 10 seconds or when the process exits. */
function keepSoon(ops: RetryOperation[]): void {
  memo = { file: codecastPath("held-writes.json"), ops };
  later ??= setTimeout(flushHeldWrites, LATER_MS);
  later.unref?.();
  if (!atExit) process.once("exit", flushHeldWrites);
  atExit = true;
}

/** Takes a refused write out of the retry queue's hands. On disk before this returns. */
export function holdWrite(op: RetryOperation, store = keep): void {
  store([...held().filter((other) => other.id !== op.id), op]);
}

/**
 * Why the live stream of an app-server Codex thread is not sent, or null when
 * it is. Codecast runs the thread, so it counts as launched: only a folder the
 * person keeps out stops it.
 */
export const liveScopeRefusal = (folder: string | undefined, config: Config): string | null =>
  folder ? transcriptScopeRefusal(folder, config, true) : null;

const LIVE = "live-";

/**
 * Holds a refused live turn, whose rollout no pass reads again. A turn is held
 * once: each call brings all its lines so far, and replaces the last. It is on
 * disk soon after. When the held writes cannot be read it waits in the queue.
 */
export function holdLiveTurn(turnId: string, write: Record<string, unknown> & { conversationId: string }, folder: string, refusal: string, queue: RetryQueue): void {
  const params = { ...write, scope: { folder, launched: true } satisfies PassScope };
  try {
    holdWrite({ id: LIVE + turnId, type: "addMessages", params, attempts: 0, nextRetryAt: 0, createdAt: Date.now() }, keepSoon);
  } catch {
    queue.add("addMessages", params, refusal);
  }
}

/** Forgets the held copies of lines that grow, once newer ones go out: released later, they would shorten what the server has. */
export function dropHeldCopies(conversationId: string, messages: unknown[]): void {
  const newer = growingUuids(messages);
  const older = (op: RetryOperation) => op.params.conversationId === conversationId && Array.isArray(op.params.messages) && op.params.messages.some((m) => newer.has(m?.messageUuid));
  try {
    if (!held().some(older)) return;
    keep(held().map((op) => older(op) ? { ...op, params: { ...op.params, messages: (op.params.messages as Array<{ messageUuid?: string }>).filter((m) => !newer.has(m.messageUuid ?? "")) } } : op));
  } catch {} // a file that cannot be read or written never stops the live line
}

/** Queues the held writes whose folder syncs again, and answers how many. */
export async function releaseHeldWrites(queue: RetryQueue, config: Config, folderOf: FolderOf): Promise<number> {
  const free = new Set<RetryOperation>();
  for (const op of held()) if (!await queuedScopeRefusal(op, config, folderOf)) free.add(op);
  // Live turns last: a queued write was made before them, also when it was held after.
  const back = held().filter((op) => free.has(op)).sort((a, b) => Number(a.id.startsWith(LIVE)) - Number(b.id.startsWith(LIVE)));
  if (back.length === 0) return 0;
  // The same line can be held twice, first half written: its newest copy goes.
  const taken = new Set<string>();
  const newest = back.reverse().map(({ type, params }) => {
    if (!Array.isArray(params.messages)) return { type, params };
    const messages = (params.messages as Array<{ messageUuid?: string }>).filter(({ messageUuid }) => {
      const line = `${params.conversationId} ${messageUuid}`;
      return !messageUuid || (!taken.has(line) && !!taken.add(line));
    });
    return { type, params: { ...params, messages } };
  });
  for (const { type, params } of newest.reverse()) {
    if (!Array.isArray(params.messages) || params.messages.length > 0) queue.add(type, params, "its folder syncs again");
  }
  queue.persistNow({ sync: true });
  keep(held().filter((op) => !free.has(op)));
  return back.length;
}

/** Test seam: the next read goes to disk, as after a restart. */
export function resetHeldWritesMemo(): void {
  clearTimeout(later);
  later = undefined;
  memo = null;
}
