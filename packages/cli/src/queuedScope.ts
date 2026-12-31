// The folders a session worked in: what a write that waits in the retry queue
// (retryQueue.ts) is judged by, and what a transcript pass waits for.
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
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { codecastPath } from "./codecastDir.js";
import type { Config } from "./config/types.js";
import { writeFileAtomic } from "./fsAtomic.js";
import { FolderNotReadableError } from "./knownValueMatcher.js";
import { folderReady, valuesInForce, whenEnvFoldersRecalled } from "./knownValueRedaction.js";
import { foldersOf, growingUuids, type RetryOperation, type RetryQueue } from "./retryQueue.js";
import { transcriptScopeRefusal, wasLaunched } from "./syncScope.js";
import { linesBefore } from "./transcriptLookBack.js";
import { readTranscriptIngest } from "./workers/ingestClient.js";
import { recordedFolders } from "./workers/ingestMetadata.js";
import { INGEST_MAX_BYTES } from "./workers/ingestTypes.js";

export interface PassScope {
  folder: string | null;
  launched: boolean;
  /** The folders the session named, whose .env values its messages may carry. */
  folders?: string[];
  /** Set when `folders` is known to be all of them. Without it a write waits for every folder the last start knew too. */
  complete?: true;
}

const KEEP = 5_000;
const passes = new Map<string, PassScope>();
/** The folders each session named, noted by its reads: a client may be read before its pass is judged. `whole` once it was read from its start. */
const named = new Map<string, { folders: Set<string>; whole: boolean }>();

/** Kept as the newest; the oldest makes room. */
function keepNewest<T>(map: Map<string, T>, sessionId: string, value: T): T {
  map.delete(sessionId);
  map.set(sessionId, value);
  if (map.size > KEEP) map.delete(map.keys().next().value!);
  return value;
}

/** What a session's transcript pass was judged by, kept for the writes it queues. */
export function notePassScope(sessionId: string, folder: string | null, launched: boolean): void {
  keepNewest(passes, sessionId, { folder, launched });
}

/** The folders a session's transcript names, on top of those it named before. Answers with all noted so far. */
function notePassFolders(sessionId: string, folders: Iterable<string>, fromStart: boolean): { folders: Set<string>; whole: boolean } {
  const before = named.get(sessionId);
  return keepNewest(named, sessionId, { folders: new Set([...before?.folders ?? [], ...folders]), whole: fromStart || !!before?.whole });
}

/** Test seam: no pass has run yet, as after a restart. */
export function forgetPassesForTests(): void {
  passes.clear();
  named.clear();
}

/**
 * The scope a write of this session is queued with. A conversation can have
 * several, the live one first: the write may hold lines of each. `folder` is
 * where an app server runs it: its turns come without a pass, so what the
 * passes noted is not all of it.
 */
export function passScope(session: string | Array<string | undefined> | undefined, folder?: string): PassScope | undefined {
  const ids = [...new Set([session].flat().filter((id): id is string => !!id))];
  const pass = ids.map((id) => passes.get(id)).find(Boolean) ?? (folder ? { folder, launched: false } : undefined);
  if (!pass) return undefined;
  const read = ids.flatMap((id) => named.get(id) ?? []); // an id that was not read has no line in the write
  const folders = [...new Set([...read.flatMap((session) => [...session.folders]), ...(folder ? [folder] : [])])];
  const complete = !folder && read.length > 0 && read.every((session) => session.whole && session.folders.size > 0);
  return { ...pass, folders, ...(complete ? { complete } : {}) };
}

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

/**
 * Throws a FolderNotReadableError while a queued write may carry a value that is
 * not known yet: one of a folder its session named, or, unless those are known
 * to be all, of any folder the last start knew. A session's id has no lines and
 * waits for its own folder alone. Asked after queuedScopeRefusal, which looks up
 * the folder of a write that came without one.
 */
export function assertValuesInForce({ type, params }: Pick<RetryOperation, "type" | "params">): void {
  const scope = params.scope as PassScope | undefined;
  const folders = foldersOf(scope).filter((folder) => path.isAbsolute(folder));
  const all = folders.length > 0 && (!!scope?.complete || type === "updateSessionId");
  if (!valuesInForce(folders) || !(all || valuesInForce(null))) throw new FolderNotReadableError();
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

// What a transcript pass read waits for the .env files of the folders its
// session worked in, so their values are hidden in the first message too.

const SAY_AFTER_MS = 1_000;
const MINUTE = 60_000;

const waitedFor = (ms: number) =>
  ms < MINUTE ? "under 1 min" : ms < 10 * MINUTE ? "1 to 10 min" : ms < 60 * MINUTE ? "10 to 60 min" : "over 1 hour";

type Clock = { now: () => number; after: (ms: number, run: () => void) => { stop: () => void } };
const realClock: Clock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return { stop: () => clearTimeout(timer) };
  },
};

/** Said to TranscriptWaits.read by a pass that finds the session's folder in what it read, and then asks foldersReady itself. */
export const NAMED_AFTER = "named after the read";

/** The folders a transcript's lines before `offset` name for the session. Read in small pieces, so the loop goes on between them. */
async function foldersBefore(file: string, offset: number): Promise<string[]> {
  const found = new Map<string, string>();
  await linesBefore(file, offset, (line) => { recordedFolders(line, found); return false; }, INGEST_MAX_BYTES);
  return [...found.values()];
}

/** Each session's wait for its folders, from the first pass that waits to the one that gets through. One of a second or more is told once at each end. */
export class TranscriptWaits {
  private waits = new Map<string, { since: number; said: boolean; timer: { stop: () => void } }>();

  constructor(private readonly warn: (line: string) => void, private readonly clock: Clock = realClock) {}

  begin(sessionId: string): void {
    if (this.waits.has(sessionId)) return;
    const wait = { since: this.clock.now(), said: false, timer: this.clock.after(SAY_AFTER_MS, () => {
      wait.said = true;
      this.warn("[SYNC-WAIT] transcript waits");
    }) };
    this.waits.set(sessionId, wait);
  }

  end(sessionId: string): void {
    const wait = this.waits.get(sessionId);
    if (!wait) return;
    this.waits.delete(sessionId);
    wait.timer.stop();
    if (wait.said) this.warn(`[SYNC-WAIT] transcript waited: ${waitedFor(this.clock.now() - wait.since)}`);
  }

  /**
   * Resolves once the .env files of every folder the session named are in force;
   * throws a FolderNotReadableError when one's are not. Without a folder those
   * are the files of each one the last start knew, as for a queued write. A
   * session read on from its middle may have named one of them before. While one
   * of them cannot be read, `earlier` looks up which are the session's, so that
   * a drive that never answers holds only the sessions that worked on it.
   */
  async foldersReady(sessionId: string, folders: Array<string | null | undefined>, fromStart = false, earlier?: () => Promise<string[]>): Promise<void> {
    const own = folders.filter((folder): folder is string => !!folder && path.isAbsolute(folder));
    let noted = notePassFolders(sessionId, own, fromStart);
    const ready = () => Promise.all([...noted.folders].map((folder) => folderReady(folder, () => this.begin(sessionId))));
    await ready();
    if (folders.includes(NAMED_AFTER) || (noted.whole && noted.folders.size)) return;
    await whenEnvFoldersRecalled();
    if (valuesInForce(null)) return;
    this.begin(sessionId);
    const before = noted.whole ? null : await earlier?.().catch(() => null); // unknown: it waits for all
    if (before) {
      noted = notePassFolders(sessionId, before.filter((folder) => path.isAbsolute(folder)), true);
      await ready();
      if (noted.folders.size) return;
    }
    throw new FolderNotReadableError();
  }

  /** readTranscriptIngest, and then foldersReady for each folder the result holds and those `named` by the pass. */
  async read(job: Parameters<typeof readTranscriptIngest>[0], ...named: Array<string | null | undefined>): ReturnType<typeof readTranscriptIngest> {
    const ingest = await readTranscriptIngest(job);
    // Cursor's database holds no folder: the pass looks it up anew each time.
    const whole = job.offset === 0 || job.client === "cursorDb";
    await this.foldersReady(job.sessionId, [ingest.metadata.cwd, ...ingest.metadata.cwds ?? [], ...named], whole, () => foldersBefore(job.file, job.offset));
    return ingest;
  }
}
