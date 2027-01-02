import type { PermissionPrompt } from "../permissionDetector.js";
import type { ParsedMessage } from '../parser.js';
import type { CodexSessionMetadata } from '../codexSessionMeta.js';
import { validCursor } from './scanTypes.js';
export const INGEST_WINDOW_ROWS = 256;
export const INGEST_PAGE_BYTES = 256 * 1024;
export const INGEST_PAGE_TOKENS = 128;
// A transcript read's own pages are longer. A message is about 60 tokens: at 128 a page, one window
// of 256 messages took some 150 round trips between two processes a loaded machine rarely runs at once.
export const INGEST_READ_PAGE_TOKENS = 2048;
export const INGEST_STRING_CHUNK = 8192;
export const INGEST_MAX_BYTES = 128 * 1024 * 1024;
export const INGEST_CLIENTS = ['claude','cursor','cursorDb','codex','gemini','opencode','pi','grok','muse','antigravity'] as const;
export type IngestIdentity = { dev: number; ino: number; birthtimeMs: number; mtimeMs: number; ctimeMs: number; size: number };
/** `mirror`: the file is a cloud agent's mirror (cloudAgents/transcript.ts) for a session that runs under `client`, not the client's own transcript. */
export type IngestJob = { client: typeof INGEST_CLIENTS[number]; file: string; sessionId: string; generation: string; identity: IngestIdentity; walIdentity?: IngestIdentity | null; offset: number; model?: string; modelKnown?: boolean; recoverBackup?: boolean; /** The most rows a windowed read returns; INGEST_WINDOW_ROWS when absent. */ rows?: number; mirror?: boolean };
/** A file rewritten whole (cursor-agent's JSONL, every cloud agent mirror): an echo matches its pending send by a clock-free receipt signature. */
export function hasClockFreeReceipts(job: Pick<IngestJob, 'client' | 'mirror'>): boolean {
  return job.client === 'cursor' || !!job.mirror;
}
/** Whether an ingest reads a byte window from `offset` (append-only logs)
 *  rather than the whole file. A cursor .jsonl and a cloud agent mirror are
 *  rewritten whole on every save, so they are read whole; cursor's older
 *  .txt is append-only. */
export function isWindowedIngest(job: Pick<IngestJob, 'client' | 'file' | 'mirror'>): boolean {
  if (job.mirror) return false;
  return job.client === 'claude' || job.client === 'codex' || job.client === 'cursor' && !job.file.endsWith('.jsonl');
}
export type IngestPayload = { action: 'open'; job: IngestJob } | { action: 'next' | 'close'; cursor: string; generation: string; sequence: number };
export type IngestToken = ['o' | 'a' | 's' | 'e' | 'z'] | ['t', string] | ['v', number | boolean | null];
export type IngestPage = { cursor: string; generation: string; sequence: number; tokens: IngestToken[]; done: boolean };
export type IngestResult = {
  messages: ParsedMessage[];
  bytesConsumed: number;
  fileSize: number;
  totalCount: number;
  maxRowId: number;
  model?: string;
  signatures?: string[];
  receiptSignatures?: string[];
  receiptOccurrences?: number[];
  rawBubbleCount?: number;
  messageTitles?: Array<string | null>;
  handoffParents?: Array<string | null>;
  metadata: {
    slug?: string; parentUuid?: string; cwd?: string; /** Every folder the lines of this read name as the session's own (Claude, Codex). */ cwds?: string[]; cliFlags?: string | null;
    summaryTitle?: string; headMessages?: ParsedMessage[];
    teamInfo?: { teamName: string; agentName: string };
    planTools?: { name: string; input: Record<string, any>; occurrence: string; /** The tool call's own id: the same in every copy of the transcript. */ toolUseId?: string; /** When the call was made (ms), from the transcript entry. */ at?: number }[];
    subagent?: { description?: string; agentType?: string };
    /** A Claude sidechain (subagent) transcript, and the session it runs inside. */
    sidechain?: { parentSessionId?: string };
    appServerHead?: string; codex?: CodexSessionMetadata; forkRoot?: string;
    completedReview?: boolean; backupAttempted?: boolean;
    title?: string; parentSessionId?: string; agentName?: string;
    /** A cloud agent's earlier titles (its mirror's meta.json): the provider's names a newer one may replace. */
    formerTitles?: string[];
    /** A cloud agent's branch (its mirror's meta.json forkAt): the session it forks, and the message it forks at. */
    forkOf?: string; forkAtUuid?: string;
    /** A cloud agent archived on the provider's site (its mirror's meta.json); absent when the provider cannot tell. */
    cloudArchived?: boolean;
    sessionExists?: boolean; internal?: boolean;
    /** An opencode session's table set: the daemon's synced count belongs to the generation its messages came from. */
    storeSource?: 'v1' | 'v2' | 'both'; turn?: 'active' | 'idle' | 'unknown';
    permissionPrompt?: PermissionPrompt | null;
    warnings: string[];
  };
};
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, any>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const text = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
function validIdentity(v: unknown): v is IngestIdentity {
  return object(v) && keys(v,['dev','ino','birthtimeMs','mtimeMs','ctimeMs','size']) && ['dev','ino','birthtimeMs','mtimeMs','ctimeMs','size'].every(k => Number.isFinite(v[k]) && v[k] >= 0) && count(v.size);
}
export function validIngestJob(v: unknown): v is IngestJob {
  return object(v) && keys(v,['client','file','sessionId','generation','identity','walIdentity','offset','model','modelKnown','recoverBackup','rows','mirror']) && INGEST_CLIENTS.includes(v.client) && text(v.file,4096) && text(v.sessionId,256) && validCursor(v.generation) && count(v.offset) && (v.model === undefined || text(v.model,4096)) && (v.modelKnown === undefined || typeof v.modelKnown === 'boolean') && (v.recoverBackup === undefined || typeof v.recoverBackup === 'boolean') && (v.rows === undefined || count(v.rows) && v.rows > 0 && v.rows <= INGEST_WINDOW_ROWS) && (v.mirror === undefined || typeof v.mirror === 'boolean') && (v.walIdentity === undefined || v.walIdentity === null || validIdentity(v.walIdentity)) && object(v.identity) && keys(v.identity,['dev','ino','birthtimeMs','mtimeMs','ctimeMs','size']) && ['dev','ino','birthtimeMs','mtimeMs','ctimeMs','size'].every(k => Number.isFinite(v.identity[k]) && v.identity[k] >= 0) && count(v.identity.size);
}
export function validIngestPayload(v: unknown): v is IngestPayload {
  return object(v) && (v.action === 'open' ? keys(v,['action','job']) && validIngestJob(v.job) : ['next','close'].includes(v.action) && keys(v,['action','cursor','generation','sequence']) && validCursor(v.cursor) && validCursor(v.generation) && count(v.sequence));
}
export function validIngestPage(v: unknown): v is IngestPage {
  if (!object(v) || !keys(v,['cursor','generation','sequence','tokens','done']) || !validCursor(v.cursor) || !validCursor(v.generation) || !count(v.sequence) || typeof v.done !== 'boolean' || !Array.isArray(v.tokens) || v.tokens.length > INGEST_READ_PAGE_TOKENS || !v.done && !v.tokens.length) return false;
  if (!v.tokens.every((t: unknown) => Array.isArray(t) && (t.length === 1 && ['o','a','s','e','z'].includes(t[0]) || t.length === 2 && (t[0] === 't' && typeof t[1] === 'string' && t[1].length <= INGEST_STRING_CHUNK || t[0] === 'v' && (t[1] === null || typeof t[1] === 'boolean' || typeof t[1] === 'number' && Number.isFinite(t[1])))))) return false;
  return Buffer.byteLength(JSON.stringify(v)) <= INGEST_PAGE_BYTES;
}
