import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { ingestWorkerHost } from './bridge.js';
import { WorkerUnavailable } from './host.js';
import { yieldScanBatch } from '../scanBatch.js';
import { IngestAssembler, ingestRetainedWeight } from './ingestTransport.js';
import { readIngestJob, ingestIdentity, sameIngestFile, samePersistedFile, sameIngestSnapshot, ingestWalIdentity, sameIngestWal } from './ingestJobs.js';
import { validIngestPage, type IngestJob, type IngestPage, type IngestResult } from './ingestTypes.js';
import { validateIngestResult } from './ingestValidation.js';
import { IngestDeadline, IngestCancelled, currentTranscriptDeadline, checkTranscriptDeadline, withTranscriptDeadline, waitForTranscriptReservation, untilDeadline } from './ingestDeadline.js';
import { MAX_QUEUE, MAX_INFLIGHT, MAX_DEADLINE_MS } from './protocol.js';
export { IngestCancelled, IngestDeadlineExceeded } from './ingestDeadline.js';
export { ingestIdentity, sameIngestFile, samePersistedFile, sameIngestSnapshot };
const ingestSources = new WeakMap<object, IngestJob>();
export const ingestSource = (result: object): Readonly<IngestJob> | undefined => ingestSources.get(result);
const ingestRecords = new WeakMap<object, {key:string;signature:string;file:string;identity:string;offset:number;client:string;weight:number;sourceSize:number;title?:string;handoffParent?:string}>();
export const ingestRecord = (message: object) => ingestRecords.get(message);
export const ingestMessageTitle = (message: object) => ingestRecords.get(message)?.title;
async function rememberIngest(result: IngestResult, job: IngestJob, checkpoint: () => void): Promise<IngestResult> {
  if (!result.handoffParents || result.handoffParents.length !== result.messages.length || !result.handoffParents.every(parent => parent === null || typeof parent === 'string' && (parent === '' || /^[0-9a-f-]{36}$/.test(parent)))) throw new Error('invalid ingest handoff facts');
  if (!result.messageTitles || result.messageTitles.length !== result.messages.length || !result.messageTitles.every(title => title === null || typeof title === 'string')) throw new Error('invalid ingest message titles');
  if (!result.signatures || result.signatures.length !== result.messages.length) throw new Error('invalid ingest signatures');
  for (let i=0;i<result.messages.length;i++) {
    const signature = result.receiptSignatures?.[i] ?? result.signatures[i];
    if (!/^[0-9a-f]{64}$/.test(signature)) throw new Error('invalid ingest signature');
    const msg=result.messages[i];
    const hash=createHash('sha256').update(JSON.stringify([job.client,job.sessionId,job.file,job.identity.dev,job.identity.ino,job.identity.birthtimeMs,msg.uuid ? ['uuid',msg.uuid.length] : result.receiptOccurrences ? ['source',result.receiptOccurrences[i]] : job.client === 'cursorDb' ? [job.offset+i] : [job.offset,i]]));
    if(msg.uuid)for(let offset=0;offset<msg.uuid.length;offset+=8192){
      hash.update(Buffer.from(msg.uuid.slice(offset,offset+8192),'utf16le'));
      if(offset%1_048_576===0){await yieldScanBatch();checkpoint();}
    }
    const key=hash.digest('hex');
    ingestRecords.set(msg,{key,signature,weight:await ingestRetainedWeight(msg,checkpoint),sourceSize:job.identity.size,title:result.messageTitles[i] ?? undefined,handoffParent:result.handoffParents[i] ?? undefined,file:job.file,offset:job.offset,client:job.client,identity:JSON.stringify([job.identity.dev,job.identity.ino,job.identity.birthtimeMs])});
    if (i % 128 === 127) await yieldScanBatch();
  }
  ingestSources.set(result, job);
  return result;
}
export async function validateTranscriptIngest(result: object): Promise<void> {
  checkTranscriptDeadline();
  const job = ingestSources.get(result);
  if (!job) throw new Error('unknown ingest source');
  const after = ingestIdentity(await fs.promises.stat(job.file));
  if (!sameIngestFile(job.identity, after) || after.size < job.identity.size || after.size === job.identity.size && !sameIngestSnapshot(job.identity, after)) throw new Error('ingest source changed before position commit');
  if (job.walIdentity !== undefined && !sameIngestWal(job.walIdentity, await ingestWalIdentity(job.file))) throw new Error('ingest WAL changed before position commit');
  checkTranscriptDeadline();
}
// The worker holds MAX_INFLIGHT reads open. Asking for one more fails it, and under load each refused
// transcript spent its whole retry burst being refused (1,564 refusals for 46 transcripts), so it waits here.
let openReads = 0;
const readWaiters: Array<() => void> = [];
async function readSlot(budget: IngestDeadline): Promise<() => void> {
  if (openReads < MAX_INFLIGHT) openReads++;
  else {
    let grant!: () => void;
    const granted = new Promise<void>(resolve => { grant = resolve; });
    readWaiters.push(grant);
    try { await untilDeadline(granted,budget); }
    catch (error) {
      const at = readWaiters.indexOf(grant);
      if (at >= 0) readWaiters.splice(at,1); else passReadSlot();
      throw error;
    }
  }
  let held = true;
  return () => { if (held) { held = false; passReadSlot(); } };
}
function passReadSlot(): void {
  const next = readWaiters.shift();
  if (next) next(); else openReads--;
}
/** A page that arrived after its caller gave up leaves its cursor open in the worker: close it. */
function closeLateRead(host: NonNullable<ReturnType<typeof ingestWorkerHost>>, page: unknown): void {
  if (!validIngestPage(page) || page.done || host.state.closed) return;
  void host.request('ingest',{action:'close',cursor:page.cursor,generation:page.generation,sequence:page.sequence + 1},{timeoutMs:5000}).catch(() => {});
}
export async function readTranscriptIngest(input: Omit<IngestJob,'identity' | 'generation' | 'walIdentity'>, options: {signal?: AbortSignal; timeoutMs?: number} = {}): Promise<IngestResult> {
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > MAX_DEADLINE_MS)) throw new Error('invalid ingest deadline');
  const parent = currentTranscriptDeadline();
  const signal = parent && options.signal ? AbortSignal.any([parent.signal,options.signal]) : parent?.signal ?? options.signal;
  const budget = new IngestDeadline(Math.min(options.timeoutMs ?? MAX_DEADLINE_MS,parent?.remaining() ?? MAX_DEADLINE_MS),signal);
  const host = ingestWorkerHost();
  const current = () => {
    budget.check();
    if (host && (host.state.closed || ingestWorkerHost() !== host)) throw new IngestCancelled('ingest stopped');
  };
  let cursor: string | undefined, sequence = 0, closeSequence = 0, hostGeneration: number | undefined;
  let job: IngestJob | undefined;
  try {
    current();
    job = {...input,generation:randomUUID(),identity:ingestIdentity(await fs.promises.stat(input.file)),...(['cursorDb','opencode'].includes(input.client) ? {walIdentity:await ingestWalIdentity(input.file)} : {})};
    current();
    const capturedJob = job;
    const finish = async (value: unknown) => {
      const result = await validateIngestResult(value,capturedJob,current);
      const after = ingestIdentity(await fs.promises.stat(capturedJob.file));
      current();
      if (!sameIngestFile(capturedJob.identity,after) || after.size < capturedJob.identity.size || after.size === capturedJob.identity.size && !sameIngestSnapshot(capturedJob.identity,after)) throw new Error('ingest source changed before application');
      if (capturedJob.walIdentity !== undefined && !sameIngestWal(capturedJob.walIdentity,await ingestWalIdentity(capturedJob.file))) throw new Error('ingest WAL changed before application');
      current();
      await rememberIngest(result,capturedJob,current);
      current();
      return result;
    };
    if (!host) return await finish(await readIngestJob(job,current));
    const assembler = new IngestAssembler();
    let endRead: (() => void) | undefined;
    try {
      endRead = await readSlot(budget);
      for (;;) {
        current();
        const page = await host.request('ingest',cursor ? {action:'next',cursor,generation:job.generation,sequence} : {action:'open',job},{timeoutMs:budget.remaining(),signal:budget.signal,onLate:page => closeLateRead(host,page)}) as IngestPage;
        closeSequence = sequence + 1;
        if (!cursor) { cursor = page.cursor; hostGeneration = host.state.generation; }
        current();
        if (!validIngestPage(page)) throw new Error('invalid ingest page or no progress');
        if (hostGeneration !== undefined && hostGeneration !== host.state.generation || page.generation !== job.generation || page.sequence !== sequence || cursor && page.cursor !== cursor) throw new Error('ingest response identity mismatch');
        hostGeneration = host.state.generation;
        cursor = page.cursor; sequence++;
        assembler.push(page.tokens);
        await yieldScanBatch();
        current();
        if (page.done) { cursor = undefined; break; }
      }
      endRead();
      return await finish(assembler.finish());
    } catch (error) {
      current();
      if (!(error instanceof WorkerUnavailable) || job.identity.size > 256 * 1024 || ['cursorDb','opencode'].includes(job.client) || job.recoverBackup) throw error;
      const result = await readIngestJob(job,current);
      current();
      return await finish(result);
    } finally { endRead?.(); }
  } finally {
    try {
      if (cursor && job && host && !host.state.closed && host.state.pid !== null && host.state.generation === hostGeneration) {
        await host.request('ingest',{action:'close',cursor,generation:job.generation,sequence:closeSequence},{timeoutMs:1000}).catch(() => {});
      }
    } finally { budget.dispose(); }
  }
}
const fileTails = new Map<string, Promise<void>>();
let transcriptReservations = 0;
const capacityWaiters = new Set<() => void>();
/** Every transcript reservation is taken; nothing about this transcript is wrong, so it is worth trying again once one frees. */
export class IngestCapacityError extends Error {
  constructor() { super('ingest reservation capacity'); this.name = 'IngestCapacityError'; }
}
// A message typed into a session is confirmed only when that session's
// transcript syncs and the server sees the echo. A burst of new transcripts
// (hundreds of Agent subagents) held every reservation for ~9 minutes, so two
// delivered messages read as undelivered to their sender (jx77htq,
// 2026-11-11). The last few reservations are kept for a session this daemon
// just typed into.
const ECHO_RESERVED_SLOTS = 6;
const ECHO_PRIORITY_MS = 5 * 60_000;
const echoAwaited = new Map<string, number>();
/** Give the session's next transcript passes the reserved slots, so the message just typed into it is confirmed. */
export function awaitDeliveryEcho(sessionId: string, now = Date.now()): void {
  echoAwaited.set(sessionId, now + ECHO_PRIORITY_MS);
  startWaitingPasses();
}
function awaitsEcho(key: string, now = Date.now()): boolean {
  if (!key.startsWith('ingest-session:')) return false;
  const sessionId = key.slice('ingest-session:'.length);
  const until = echoAwaited.get(sessionId);
  if (until === undefined) return false;
  if (until > now) return true;
  echoAwaited.delete(sessionId);
  return false;
}
export const ORDINARY_RESERVATIONS = MAX_QUEUE + MAX_INFLIGHT - ECHO_RESERVED_SLOTS;
function reservationLimit(key: string): number {
  return awaitsEcho(key) ? MAX_QUEUE + MAX_INFLIGHT : ORDINARY_RESERVATIONS;
}
/** Resolves once a transcript reservation is free, or after timeoutMs, whichever comes first. */
export function waitForIngestCapacity(timeoutMs: number): Promise<void> {
  if (transcriptReservations < ORDINARY_RESERVATIONS) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); capacityWaiters.delete(done); resolve(); };
    const timer = setTimeout(done, timeoutMs);
    capacityWaiters.add(done);
  });
}
/**
 * Run a transcript sync that must not be dropped for want of a reservation.
 * A catch-up sweep is the only pass that will look at a transcript nobody is
 * still writing, so a refusal there would leave it unsynced until the next
 * daemon start; a live pass that retried at once would spin against a full
 * pool. Both wait for a slot instead, a bounded number of times. A freed slot
 * wakes one waiter, the longest waiting, so waiters don't spend their attempts
 * racing each other for it.
 */
export async function retryOnIngestCapacity<T>(run: () => Promise<T>, {attempts = 10, waitMs = 30_000}: {attempts?: number; waitMs?: number} = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (!(error instanceof IngestCapacityError) || attempt >= attempts) throw error;
      await waitForIngestCapacity(waitMs);
    }
  }
}
// How many passes work at once; the others wait, and their deadline starts when their work does. All
// of them share one worker, one loop and one paced connection: with thirty at it together on a loaded
// machine each got a thirtieth, none finished inside its deadline, and all began again.
const ACTIVE_PASSES = 4 * MAX_INFLIGHT;
const ECHO_ACTIVE_PASSES = 2;
type WaitingPass = {key: string; start: () => void};
const waitingPasses: WaitingPass[] = [];
let activePasses = 0;
function startWaitingPasses(): void {
  for (;;) {
    const echo = waitingPasses.findIndex(pass => awaitsEcho(pass.key));
    const pass = waitingPasses[Math.max(echo,0)];
    if (!pass || activePasses >= ACTIVE_PASSES + (echo >= 0 ? ECHO_ACTIVE_PASSES : 0)) return;
    waitingPasses.splice(waitingPasses.indexOf(pass),1);
    activePasses++;
    pass.start();
  }
}
/** Resolves with the function that gives the place back, once this pass may work. */
function enterPass(key: string, signal?: AbortSignal): Promise<() => void> {
  return new Promise((resolve,reject) => {
    const leave = () => {
      waitingPasses.splice(waitingPasses.indexOf(pass),1);
      reject(new IngestCancelled('ingest stopped'));
    };
    const pass: WaitingPass = {key,start:() => {
      signal?.removeEventListener('abort',leave);
      let held = true;
      resolve(() => { if (held) { held = false; activePasses--; startWaitingPasses(); } });
    }};
    if (signal?.aborted) { reject(new IngestCancelled('ingest stopped')); return; }
    signal?.addEventListener('abort',leave,{once:true});
    waitingPasses.push(pass);
    startWaitingPasses();
  });
}
const passPlaces = new WeakMap<IngestDeadline, {key: string; leave: () => void; signal?: AbortSignal}>();
/**
 * Between two windows of one transcript: what came before is committed, so the
 * deadline starts again for the next window, after any pass already waiting has
 * had its turn. A long backlog then neither outlasts one deadline nor holds the
 * others up.
 */
export async function nextTranscriptWindow(): Promise<void> {
  const deadline = currentTranscriptDeadline();
  if (!deadline) return;
  deadline.check();
  const place = passPlaces.get(deadline);
  if (place && waitingPasses.length) {
    deadline.pause();
    place.leave();
    place.leave = await enterPass(place.key,place.signal);
  }
  deadline.restart();
}
/** Run `work` once every earlier holder of this key has settled. */
async function inKeyOrder<T>(key: string, waiting: {timeoutMs?: number; signal?: AbortSignal}, work: () => Promise<T>): Promise<T> {
  const before = fileTails.get(key);
  let release!: () => void;
  const tail = new Promise<void>(resolve => { release = resolve; });
  fileTails.set(key,tail);
  let entered = false;
  const passTurn = () => {
    release();
    if (fileTails.get(key) === tail) fileTails.delete(key);
  };
  try {
    await withTranscriptDeadline(() => waitForTranscriptReservation(before,currentTranscriptDeadline()!),waiting);
    entered = true;
    // The lock is held until the pass has actually settled, even past its
    // deadline: a successor must never run beside an expired pass that can
    // still resume (it would rewind positions or drop receipts the
    // successor just wrote).
    return await work();
  } finally {
    // Only a waiter that gave up is not entered: its turn in this key's order
    // waits for the pass ahead, and one nobody queued behind hands it straight back.
    if (entered || !before) passTurn();
    else if (fileTails.get(key) === tail) { fileTails.set(key,before); release(); }
    else void before.then(passTurn);
  }
}
export async function serializeTranscript<T>(key: string, run: () => Promise<T>, options: {signal?: AbortSignal; timeoutMs?: number} = {}): Promise<T> {
  const bounded = async () => {
    checkTranscriptDeadline();
    const result = await run();
    checkTranscriptDeadline();
    return result;
  };
  if (currentTranscriptDeadline()) return inKeyOrder(key,options,bounded);
  if (transcriptReservations >= reservationLimit(key)) throw new IngestCapacityError();
  transcriptReservations++;
  try {
    return await inKeyOrder(key,options,async () => {
      const leave = await enterPass(key,options.signal);
      const place = {key,leave,signal:options.signal};
      try {
        return await withTranscriptDeadline(() => {
          const deadline = currentTranscriptDeadline()!;
          passPlaces.set(deadline,place);
          // A pass hung past its deadline keeps its transcript, never a place others need.
          deadline.signal.addEventListener('abort',() => place.leave(),{once:true});
          return bounded();
        },options);
      } finally { place.leave(); }
    });
  } finally {
    // A reservation counts a pass in progress or waiting; one that gave up has none, so its slot frees now.
    transcriptReservations--; capacityWaiters.values().next().value?.();
  }
}
// One (uuid, signature) pair into the watermark hash. Length-prefixed so no
// two different pair sequences can feed the hash the same bytes.
async function hashSignatureEntry(hash: ReturnType<typeof createHash>, uuid: string, signature: string, tick: {chunks: number}): Promise<void> {
  for (const value of [uuid, signature]) {
    hash.update(String(value.length)).update(":");
    for (let offset = 0; offset < value.length; offset += 8192) {
      hash.update(value.slice(offset, offset + 8192));
      if (++tick.chunks % 128 === 0) { await new Promise<void>(resolve => setImmediate(resolve)); checkTranscriptDeadline(); }
    }
  }
}

/** The persisted fingerprint of a signature-synced transcript: an ordered hash of every synced (uuid, signature). */
export async function transcriptSignatureWatermark(signatures: ReadonlyMap<string,string>, drop = 0): Promise<string> {
  const hash = createHash("sha256"), tick = {chunks: 0};
  let remaining = signatures.size - drop;
  for (const [uuid, signature] of signatures) {
    if (remaining-- <= 0) break;
    await hashSignatureEntry(hash, uuid, signature, tick);
  }
  return hash.digest("hex");
}

/**
 * Which of a transcript's messages a previous daemon already synced, proven
 * from the watermark it persisted, or null when nothing can be proven.
 *
 * The synced set is built in file order (computeIngestSyncDelta), so what was
 * synced is a prefix of the current file: messages appended since, and a last
 * message still streaming under the same uuid, only ever change the tail.
 * Hashing the current pairs in order and comparing at every prefix finds that
 * point exactly. A last message still streaming under its uuid carries a
 * signature that changed since, so its own pair can never match; that is what
 * the settled watermark (the same hash one entry short) is for. Without this a restart forgot every signature-synced
 * transcript and re-sent each one whole: 97,225 messages in 6,734 passes over
 * one day of restarts on 2026-09-17.
 */
export async function provenSyncedPrefix(messages: ReadonlyArray<{uuid?: string}>, signatures: string[], watermarks: ReadonlyArray<string | undefined>): Promise<Map<string,string> | null> {
  if (signatures.length !== messages.length) return null;
  const targets = new Set(watermarks.filter((w): w is string => !!w));
  if (!targets.size) return null;
  const hash = createHash("sha256"), tick = {chunks: 0}, prefix = new Map<string,string>();
  let best: Map<string,string> | null = null;
  for (let i = 0; i < messages.length; i++) {
    const uuid = messages[i].uuid;
    if (!uuid) continue; // never in a synced set: always re-offered
    if (prefix.has(uuid)) break; // a repeated uuid breaks the order the hash assumed
    prefix.set(uuid, signatures[i]);
    await hashSignatureEntry(hash, uuid, signatures[i], tick);
    // Longest wins: `settled` matches one entry before `watermark` does.
    if (targets.has(hash.copy().digest("hex"))) best = new Map(prefix);
  }
  return best;
}

export async function computeIngestSyncDelta<T extends {uuid?: string}>(messages: T[], signatures: string[], synced: ReadonlyMap<string,string>): Promise<{newMessages:T[];orphanUuids:string[];nextSynced:Map<string,string>}> {
  if (signatures.length !== messages.length) throw new Error('invalid ingest signatures');
  const nextSynced = new Map<string,string>(), newMessages:T[] = [], orphanUuids:string[] = [];
  for (let i=0;i<messages.length;i++) {
    const m=messages[i],sig=signatures[i];
    if (!/^[0-9a-f]{64}$/.test(sig)) throw new Error('invalid ingest signature');
    if (!m.uuid) newMessages.push(m);
    else { nextSynced.set(m.uuid,sig); if (synced.get(m.uuid) !== sig) newMessages.push(m); }
    if (i % 128 === 127) await yieldScanBatch();
  }
  let checked = 0;
  for (const uuid of synced.keys()) {
    if (!nextSynced.has(uuid)) orphanUuids.push(uuid);
    if (++checked % 128 === 0) await yieldScanBatch();
  }
  return {newMessages,orphanUuids,nextSynced};
}
