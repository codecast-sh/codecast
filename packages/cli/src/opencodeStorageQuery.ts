// Read-only access to OpenCode's SQLite store, over either generation of it. Kept off opencodeStorage.ts so the poll
// worker and the ingest worker load this module without pulling the watcher, the position tracker or EventEmitter.
// It is one file on purpose: the daemon's static graph has a file ceiling (bench/bootGraph.guard.test.ts), and the
// readers belong together. Four parts, in order:
//   1. which store a database holds (2.x, 1.x, both, neither)
//   2. 2.x rows -> the 1.x message and part rows the existing assembly and parser read
//   3. every read of a session store: poll delta, existence, directory, session list, whole session
//   4. the read-only open and the poll worker's entry point
import * as fs from "fs";
import * as path from "path";
import type { Database } from "bun:sqlite";
import { assembleOpencodeRows, type SessionRow } from "./opencodeTranscriptAssembly.js";

// ---- 1. which store a database holds ----
// Which OpenCode session store a database holds. OpenCode 1.x keeps sessions in
// `session`, `message` and `part`. OpenCode 2.x keeps them in `session_v2`,
// `session_message` and `session_part`, and imports the 1.x tables once, so an
// upgraded file holds both and 2.x never writes the old ones again. The answer
// comes from the tables the file has and never from a version string, and every
// open asks again: an upgrade happens while the daemon runs.

/** The one shape every reader needs from a SQLite handle (bun:sqlite and node:sqlite both fit through a wrapper). */
export type OpencodeSql = { query(sql: string): { get(...params: any[]): any; all(...params: any[]): any[] } };

export type OpencodeStoreKind = "v2" | "v1" | "both" | "neither";

// The table that names sessions identifies a generation: a store with `session_v2` is 2.x, one with `session` is 1.x.
// A store missing the message or part table beside it is a broken one, and the read that needs them fails on it as
// it always has, rather than the store reading as one without sessions.
const V2_SESSIONS = "session_v2";
const V1_SESSIONS = "session";

/** The tables of the set the readers consult, as the file has them now. `session_part` is later than `session_v2`
 *  (migration 20261029002625 against 20260804233008): a store between the two holds the assistant content inline in
 *  `session_message.data`, and has no such table. */
function presentTables(db: OpencodeSql): Set<string> {
  return new Set(
    db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${V2_SESSIONS}','${V1_SESSIONS}','session_part')`)
      .all()
      .map((row: { name: string }) => row.name),
  );
}

export function opencodeStoreKind(db: OpencodeSql): OpencodeStoreKind {
  const names = presentTables(db);
  const v2 = names.has(V2_SESSIONS);
  const v1 = names.has(V1_SESSIONS);
  if (v2 && v1) return "both";
  return v2 ? "v2" : v1 ? "v1" : "neither";
}

export const hasV2 = (kind: OpencodeStoreKind): boolean => kind === "v2" || kind === "both";
export const hasV1 = (kind: OpencodeStoreKind): boolean => kind === "v1" || kind === "both";

const warned = new Set<string>();

/** A database with neither set of tables is an OpenCode version this reader cannot read, which is not the same as
 *  an empty store. Said once per file. A later open that finds tables reads normally and says nothing. */
export function warnUnreadableOpencodeStore(dbPath: string): void {
  if (warned.has(dbPath)) return;
  warned.add(dbPath);
  console.warn(`[opencode] ${dbPath} has neither the 1.x "session" table nor the 2.x "session_v2" one: this OpenCode version cannot be read, its sessions are not synced`);
}

export function resetUnreadableOpencodeStoreWarnings(): void {
  warned.clear();
}

// ---- 2. 2.x rows to the 1.x transcript rows ----
// OpenCode 2.x session rows -> the 1.x message and part rows the existing
// assembly (opencodeTranscriptAssembly.ts) and parser (parseOpencodeSessionFile)
// already read. One converter instead of a second parser: the transcript a 2.x
// session produces is by construction the one a 1.x session produces.
//
// Row shapes are taken from OpenCode's source (sst/opencode v2.5.1 and v2.6.6):
//   packages/schema/src/session-message.ts  message variants and assistant content
//   packages/core/src/session/{sql,stored,history}.ts  how rows hold them
//   packages/core/src/database/v1-migration.bun.ts  how a 1.x row became a 2.x row
// A message type or content type this file does not know is skipped, as the 1.x
// reader skips a part type it does not know.

export interface V2MessageRow { id: string; type: string; time_created: number; data: string }
export interface V2PartRow { message_id: string; ordinal: number; type: string; data: string }
export interface V1Rows {
  messageRows: { id: string; data: string }[];
  partRows: { message_id: string; id: string; data: string }[];
}
/** The bytes of a stored media ref as a data URL, or null when it is gone, too large or not an image. */
export type MediaResolver = (uri: string, mime: string) => string | null;

type Json = Record<string, any>;

const ERROR_BODY_CAP = 4096;

function parse(data: string): Json | null {
  try {
    const value = JSON.parse(data);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function millis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}

// Ids only need to sort in author order inside one message (the parser sorts parts by id).
const partId = (index: number, suffix = ""): string => `prt_${String(index).padStart(8, "0")}${suffix}`;

// 1.x kept the error under the generic wrapper's name. 2.x names the failure itself (`provider.go-limit`, ...), and that
// type rides along as `name` so a later reader can tell failures apart. The parser reads `data.message`.
function v1Error(error: Json): Json {
  const body = typeof error.response?.body === "string" ? error.response.body.slice(0, ERROR_BODY_CAP) : undefined;
  return {
    name: typeof error.type === "string" ? error.type : "UnknownError",
    data: {
      message: typeof error.message === "string" ? error.message : "",
      ...(typeof error.status === "number" ? { statusCode: error.status } : {}),
      ...(body ? { responseBody: body } : {}),
    },
  };
}

function toolText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap((item) => (item && item.type === "text" && typeof item.text === "string" ? [item.text] : [])).join("\n");
}

function mediaPart(file: Json, resolve: MediaResolver): Json | null {
  const mime = typeof file.mime === "string" ? file.mime : "";
  if (!mime.startsWith("image/")) return null;
  const uri = typeof file.uri === "string" ? file.uri : "";
  const url = typeof file.data === "string" && file.data
    ? `data:${mime};base64,${file.data}`
    : uri.startsWith("data:") ? uri : uri.startsWith("media:") ? resolve(uri, mime) : null;
  return url ? { type: "file", mime, ...(typeof file.name === "string" ? { filename: file.name } : {}), url } : null;
}

function toolPart(part: Json, resolve: MediaResolver): Json[] {
  const state = part.state && typeof part.state === "object" ? part.state : {};
  const input = state.input && typeof state.input === "object" ? state.input : {};
  const status = state.status;
  const out: Json = { type: "tool", callID: typeof part.id === "string" ? part.id : "", tool: typeof part.name === "string" ? part.name : "" };
  const files: Json[] = [];
  if (status === "completed" || status === "error") {
    const items = Array.isArray(state.content) ? state.content : [];
    for (const item of items) if (item?.type === "file") {
      const image = mediaPart(item, resolve);
      if (image) files.push(image);
    }
    out.state = status === "completed"
      ? { status, input, output: toolText(items) }
      : { status, input, error: typeof state.error?.message === "string" ? state.error.message : toolText(items) };
  } else {
    // streaming holds the input as a string still being written: no object to show yet
    out.state = status === "running" ? { status, input } : { status: "pending", input: {} };
  }
  return [out, ...files];
}

function contentParts(content: unknown[], resolve: MediaResolver): Json[] {
  const parts: Json[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Json;
    if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") parts.push({ type: p.type, text: p.text });
    else if (p.type === "tool") parts.push(...toolPart(p, resolve));
  }
  return parts;
}

// What the parser (foldOpencodeParts) counts as something to show: text, reasoning, a tool call or an image.
function hasVisibleBody(bodies: Json[]): boolean {
  return bodies.some((body) => body.type === "tool" || body.type === "file" || ((body.type === "text" || body.type === "reasoning") && typeof body.text === "string" && body.text.trim() !== ""));
}

// A `!command` message as the bash tool part a 1.x session holds for it. A command that ran and exited 0 completed.
// One that exited nonzero, timed out or was killed is an error, with its output and how it ended.
function shellPart(data: Json, id: string): Json {
  const input = { command: typeof data.command === "string" ? data.command : "" };
  const out: Json = { type: "tool", callID: typeof data.shellID === "string" ? data.shellID : id, tool: "bash" };
  const text = typeof data.output?.output === "string" ? data.output.output : "";
  const note = data.output?.truncated === true ? "\n[output truncated]" : "";
  if (data.status === "running") out.state = { status: "running", input };
  else if (data.status === "exited" && (data.exit === undefined || data.exit === 0)) out.state = { status: "completed", input, output: text + note };
  else {
    const ended = data.status === "exited" ? `exit ${data.exit}` : data.status === "timeout" ? "timed out" : data.status === "killed" ? "killed" : "ended without a status";
    out.state = { status: "error", input, error: `${text}${note}${text ? "\n" : ""}[${ended}]` };
  }
  return out;
}

/** What a failed message's own error banner adds to that message's id. */
const FAILED_SUFFIX = "_failed";

/**
 * Convert one session's 2.x rows. `messages` come in `seq` order and `parts` in `message_id, ordinal` order.
 * `legacySummaryIds` maps a compaction message's id to the id its summary had as a 1.x message, from a database that
 * still holds the old tables: the import dropped that message and kept the compaction under the id of the prompt that
 * started it, so the summary keeps the id a synced conversation already holds and is not shown twice.
 */
export function convertV2Rows(
  messages: V2MessageRow[],
  parts: V2PartRow[],
  resolve: MediaResolver,
  legacySummaryIds: ReadonlyMap<string, string> = new Map(),
): V1Rows {
  const byMessage = new Map<string, V2PartRow[]>();
  for (const part of parts) {
    const list = byMessage.get(part.message_id);
    if (list) list.push(part);
    else byMessage.set(part.message_id, [part]);
  }

  const out: V1Rows = { messageRows: [], partRows: [] };
  const push = (id: string, info: Json, bodies: Json[]) => {
    out.messageRows.push({ id, data: JSON.stringify(info) });
    bodies.forEach((body, index) => out.partRows.push({ message_id: id, id: partId(index), data: JSON.stringify(body) }));
  };
  // The turn's failure is shown once. An assistant message that failed is not the end of the turn when another
  // assistant message follows it before the turn settles (2.x retries in a new message), so its banner waits for the
  // next row: another assistant message drops it, anything else shows it. `shown` stops the `idle` message that
  // repeats the same failure from adding a second banner.
  let pending: { id: string; info: Json } | null = null;
  let shown = false;
  const banner = (id: string, created: number, error: Json) => ({ id, info: { role: "assistant", time: { created, completed: created }, error } });
  const flush = () => {
    if (!pending) return;
    push(pending.id, pending.info, []);
    pending = null;
    shown = true;
  };

  for (const row of messages) {
    const data = parse(row.data);
    if (!data) continue;
    const created = millis(data.time?.created) ?? row.time_created;
    if (row.type === "user") {
      flush();
      shown = false;
      const bodies: Json[] = [];
      if (typeof data.text === "string" && data.text) bodies.push({ type: "text", text: data.text });
      for (const file of Array.isArray(data.files) ? data.files : []) {
        const image = file && typeof file === "object" ? mediaPart(file, resolve) : null;
        if (image) bodies.push(image);
      }
      push(row.id, { role: "user", time: { created } }, bodies);
    } else if (row.type === "assistant") {
      pending = null;
      const stored = (byMessage.get(row.id) ?? []).flatMap((part) => {
        const body = parse(part.data);
        return body ? [{ type: part.type, ...body }] : [];
      });
      const inline = Array.isArray(data.content) ? data.content : [];
      const bodies = contentParts([...stored, ...inline], resolve);
      // A message that is still retrying has not failed: its `error` (when set at all) is the attempt's, not the turn's.
      const failed = data.error && typeof data.error === "object" && !data.retry ? v1Error(data.error) : undefined;
      const info = {
        role: "assistant",
        time: { created, ...(millis(data.time?.completed) !== undefined ? { completed: millis(data.time?.completed) } : {}) },
        ...(typeof data.model?.id === "string" ? { modelID: data.model.id } : {}),
        ...(typeof data.model?.providerID === "string" ? { providerID: data.model.providerID } : {}),
        ...(failed ? { error: failed } : {}),
      };
      if (!failed) {
        push(row.id, info, bodies);
      } else if (hasVisibleBody(bodies)) {
        // The parser shows an error only for a message with nothing else to show, so the failure of a message that
        // got as far as writing output is its own message after it.
        push(row.id, info, bodies);
        // A person who stopped the turn sees the output end there, as in 1.x: that is no failure to report.
        if (failed.name !== "aborted") pending = banner(`${row.id}${FAILED_SUFFIX}`, millis(data.time?.completed) ?? created, failed);
      } else {
        pending = { id: row.id, info };
      }
    } else if (row.type === "shell") {
      // A `!command` the person ran: the 1.x transcript shows it as a bash tool call with its output.
      flush();
      push(row.id, {
        role: "assistant",
        time: { created, ...(millis(data.time?.completed) !== undefined ? { completed: millis(data.time?.completed) } : {}) },
      }, [shellPart(data, row.id)]);
    } else if (row.type === "compaction") {
      flush();
      const id = legacySummaryIds.get(row.id) ?? row.id;
      if (data.status === "completed" && typeof data.summary === "string" && data.summary) {
        push(id, { role: "assistant", time: { created, completed: created } }, [{ type: "text", text: data.summary }]);
      } else if (data.status === "failed" && data.error && typeof data.error === "object") {
        push(id, banner(id, created, v1Error(data.error)).info, []);
        shown = true;
      }
    } else if (row.type === "idle") {
      // A turn that failed before any assistant message existed leaves its error here and nowhere else.
      if (pending) flush();
      else if (data.outcome === "failed" && data.error && typeof data.error === "object" && !shown) {
        const note = banner(row.id, created, v1Error(data.error));
        push(note.id, note.info, []);
      }
      shown = false;
    }
    // agent-switched, model-switched, location-switched, synthetic, system, skill: not part of the transcript
  }
  flush();
  return out;
}

// ---- 3. reading a session store ----
// Every read of an OpenCode session store, over either set of tables. The poll
// worker, the existence check, the cwd lookup, the profile store lists and the
// ingest worker all come here, so the 2.x/1.x decision (opencodeStoreKind above) is
// made in one place and on every call.
//
// A database holding both sets is an upgraded 1.x file. An imported session is in both, and the person may go on in
// either version, so it reads from both (mergedSession below): the 2.x list, plus the 1.x messages made after the
// newest message the two share. A session in one set reads from that set.
// The 2.x import keeps a message's id and its time_updated, so an imported
// session does not look changed to a poll that resumes from a saved watermark.

export type OpencodeDelta = { globalMax: number; sessionIds: string[]; /** neither set of tables: not an empty store */ unreadable?: true };

export class OpencodeStoreUnreadableError extends Error {
  constructor() { super("opencode store has neither the 1.x nor the 2.x session tables"); }
}
export const OPENCODE_LIMIT_ERROR = "Opencode rows resource limit";

const maxOf = (table: string): string => `SELECT MAX(time_updated) mx FROM ${table}`;

/** The newest `time_updated` in the store and every session that has a row past `watermark`. 2.x writes a part row
 *  with a new `time_updated` for every part it adds or changes (tool parts included) and bumps the message row when
 *  its envelope changes, so these three tables are the ones a streaming turn moves. None of them has an index on
 *  `time_updated` (1.x had none either), so both queries scan: the caller gates them on the file's mtime. */
export function queryOpencodeStoreDelta(db: OpencodeSql, watermark: number, kind: OpencodeStoreKind = opencodeStoreKind(db)): OpencodeDelta {
  if (kind === "neither") return { globalMax: 0, sessionIds: [], unreadable: true };
  const tables: [string, string][] = [];
  if (hasV2(kind)) tables.push(["session_message", "session_id"], ["session_v2", "id"], ...(presentTables(db).has("session_part") ? [["session_part", "session_id"] as [string, string]] : []));
  if (hasV1(kind)) tables.push(["message", "session_id"], ["part", "session_id"], ["session", "id"]);
  const globalMax = db.query(`SELECT MAX(mx) AS mx FROM (${tables.map(([t]) => maxOf(t)).join(" UNION ALL ")})`).get()?.mx ?? 0;
  if (globalMax <= watermark) return { globalMax, sessionIds: [] };
  const changed = db.query(
    `SELECT DISTINCT sid FROM (${tables.map(([t, col], i) => `SELECT ${col} AS sid FROM ${t} WHERE time_updated > ?${i + 1}`).join(" UNION ALL ")})`,
  ).all(...tables.map(() => watermark));
  return { globalMax, sessionIds: changed.map((row: { sid: string }) => row.sid) };
}

/** Where a session is held: "both" for a session an upgraded file holds in each set, which reads as one merged list
 *  (readOpencodeSession). null when neither holds it. The answer for every reader (poll, existence, directory, lists,
 *  ingest), so they cannot disagree, and it asks only for the session's row in each set. */
export type OpencodeSource = "v2" | "v1" | "both";

export function opencodeSessionSource(db: OpencodeSql, sessionId: string, kind: OpencodeStoreKind = opencodeStoreKind(db)): OpencodeSource | null {
  if (kind === "neither") return null;
  if (kind !== "both") return db.query(`SELECT 1 FROM ${kind === "v2" ? V2_SESSIONS : V1_SESSIONS} WHERE id = ? LIMIT 1`).get(sessionId) != null ? kind : null;
  const row = db.query("SELECT EXISTS(SELECT 1 FROM session_v2 WHERE id = ?) AS in_v2, EXISTS(SELECT 1 FROM session WHERE id = ?) AS in_v1").get(sessionId, sessionId);
  return row.in_v2 && row.in_v1 ? "both" : row.in_v2 ? "v2" : row.in_v1 ? "v1" : null;
}

export function opencodeSessionDirectory(db: OpencodeSql, sessionId: string): string | null | undefined {
  const source = opencodeSessionSource(db, sessionId);
  if (source === null) return undefined;
  return db.query(`SELECT directory FROM ${source === "v1" ? "session" : "session_v2"} WHERE id = ?`).get(sessionId)?.directory ?? undefined;
}

/** The newest session ids across both table sets, newest first. */
export function listOpencodeSessionIds(db: OpencodeSql, limit: number): string[] {
  const kind = opencodeStoreKind(db);
  if (kind === "neither") throw new OpencodeStoreUnreadableError();
  const rows: { id: string; time_updated: number }[] = [];
  if (hasV2(kind)) rows.push(...db.query("SELECT id, time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT ?").all(limit));
  if (hasV1(kind)) rows.push(...db.query("SELECT id, time_updated FROM session ORDER BY time_updated DESC LIMIT ?").all(limit));
  rows.sort((a, b) => b.time_updated - a.time_updated);
  return [...new Set(rows.map((row) => row.id))].slice(0, limit);
}

export interface OpencodeSessionRead {
  source: OpencodeSource;
  directory: string | null;
  title: string | null;
  parentId?: string | null;
  agent?: string | null;
  /** the `opencode export` JSON, or null when the session has no readable message */
  content: string | null;
}

export interface OpencodeReadOptions {
  dbPath: string;
  /** a malformed row is an error, not a skipped row */
  strict?: boolean;
  /** refuse a session past this many rows or bytes (message and part rows, and the media a 2.x message refers to) */
  limits?: { rows: number; bytes: number };
}

const DEFAULT_MEDIA_BYTES = 128 * 1024 * 1024;
const HASH_RE = /^[0-9a-f]{64}$/;

function checkLimits(db: OpencodeSql, tables: string[], sessionId: string, limits: { rows: number; bytes: number } | undefined): number {
  let bytes = 0;
  if (!limits) return bytes;
  for (const table of tables) {
    const size = db.query(`SELECT count(*) AS rows, coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM ${table} WHERE session_id = ?`).get(sessionId);
    bytes += size.bytes;
    if (size.rows > limits.rows || bytes > limits.bytes) throw new Error(OPENCODE_LIMIT_ERROR);
  }
  return bytes;
}

/** Media a 2.x message refers to by hash: the `blob` table holds the bytes of an older upload, the blob store keeps
 *  newer ones as files named by hash beside the database (`<data>/blobs/<hash>`, blob_v2 holds what is known about
 *  them). A blob that is gone, not an image or past the budget reads as absent, except past the budget, which is the
 *  same resource limit a 1.x session with that much inline media hits. */
function mediaResolver(db: OpencodeSql, dbPath: string, budget: { left: number }): MediaResolver {
  const take = (bytes: number) => {
    budget.left -= bytes;
    if (budget.left < 0) throw new Error(OPENCODE_LIMIT_ERROR);
  };
  return (uri, mime) => {
    const hash = uri.slice("media:".length);
    if (!HASH_RE.test(hash)) return null;
    try {
      const legacy = db.query("SELECT bytes FROM blob WHERE hash = ?").get(hash);
      if (legacy) {
        take(legacy.bytes);
        const row = db.query("SELECT data FROM blob WHERE hash = ?").get(hash);
        return row?.data ? `data:${mime};base64,${Buffer.from(row.data).toString("base64")}` : null;
      }
    } catch (error) {
      if (error instanceof Error && error.message === OPENCODE_LIMIT_ERROR) throw error;
    }
    try {
      if (!db.query("SELECT 1 FROM blob_v2 WHERE hash = ? LIMIT 1").get(hash)) return null;
      const file = path.join(path.dirname(dbPath), "blobs", hash);
      // A regular file only: a link planted under blobs/ must not read whatever it points at.
      if (!fs.lstatSync(file).isFile()) return null;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return null;
        take(stat.size);
        return `data:${mime};base64,${fs.readFileSync(fd).toString("base64")}`;
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error instanceof Error && error.message === OPENCODE_LIMIT_ERROR) throw error;
      return null;
    }
  };
}

/** The subagent parent and agent of a session, from the columns a store has (an older store lacks them). */
function sessionLineage(db: OpencodeSql, table: "session" | "session_v2", sessionId: string): { parent_id: string | null; agent: string | null } | undefined {
  const columns = new Set(db.query(`PRAGMA table_info(${table})`).all().map((row: { name: string }) => row.name));
  return columns.has("parent_id") && columns.has("agent") ? db.query(`SELECT parent_id, agent FROM ${table} WHERE id = ?`).get(sessionId) : undefined;
}

/** 1.x summary messages by the compaction message that started them (see convertV2Rows). */
function legacySummaryIds(db: OpencodeSql, sessionId: string): Map<string, string> {
  const ids = new Map<string, string>();
  // A row that is not JSON is skipped here the way the assembly skips it. CASE keeps json_extract off such a row.
  for (const row of db.query("SELECT id, json_extract(data, '$.parentID') AS parent FROM message WHERE session_id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.summary') = 1 ELSE 0 END").all(sessionId)) {
    if (typeof row.parent === "string") ids.set(row.parent, row.id);
  }
  return ids;
}

/** What a message id a synced conversation holds is in the 2.x store. The ids codecast shows differ from the store's in
 *  two places (see convertV2Rows), and a message typed in 1.x after the import is not in the store at all.
 *  - `same`: 2.x holds this id (an ordinary message, a reply to a retried compaction, a compaction itself).
 *  - `compaction`: the id of a successful compaction's summary, kept from 1.x. `id` is the compaction message 2.x holds.
 *  - `after-failed`: the id is a failed message's banner (`<id>_failed`). `id` is the `session_message` after the
 *    failed message, the one a cut that keeps the failed message and drops what follows names.
 *  - `full`: a banner of the last message, nothing follows it, so the cut is the whole session.
 *  - `v1-only`: only the 1.x tables hold it, so 2.x has no such message, and neither has anything built on it.
 *  - `unknown`: neither set holds it. */
export type OpencodeV2MessageRef =
  | { kind: "same"; id: string }
  | { kind: "compaction"; id: string }
  | { kind: "after-failed"; id: string }
  | { kind: "full" }
  | { kind: "v1-only" }
  | { kind: "unknown" };

/** The id OpenCode 2.x knows for a message id a conversation holds (see OpencodeV2MessageRef). Read-only. A store
 *  without 2.x tables holds nothing in 2.x: every id it knows is `v1-only` or `unknown`. */
export function opencodeV2MessageId(db: OpencodeSql, sessionId: string, heldId: string): OpencodeV2MessageRef {
  const kind = opencodeStoreKind(db);
  const inV2 = (id: string): boolean => hasV2(kind) && db.query("SELECT 1 FROM session_message WHERE id = ? AND session_id = ?").get(id, sessionId) != null;
  if (inV2(heldId)) return { kind: "same", id: heldId };
  if (hasV2(kind) && heldId.endsWith(FAILED_SUFFIX)) {
    const failed = heldId.slice(0, -FAILED_SUFFIX.length);
    if (inV2(failed)) {
      const next = db.query("SELECT id FROM session_message WHERE session_id = ? AND seq > (SELECT seq FROM session_message WHERE id = ?) ORDER BY seq LIMIT 1").get(sessionId, failed);
      return next ? { kind: "after-failed", id: next.id } : { kind: "full" };
    }
  }
  if (!hasV1(kind)) return { kind: "unknown" };
  const held = db.query("SELECT data FROM message WHERE id = ? AND session_id = ?").get(heldId, sessionId);
  if (!held) return { kind: "unknown" };
  // A summary that 2.x folded into its compaction message: the compaction row is the prompt the summary answers.
  const parent = parse(held.data)?.summary === true ? parse(held.data)?.parentID : undefined;
  if (typeof parent === "string" && hasV2(kind) && db.query("SELECT 1 FROM session_message WHERE id = ? AND session_id = ? AND type = 'compaction'").get(parent, sessionId)) return { kind: "compaction", id: parent };
  return { kind: "v1-only" };
}

// An imported session is in both sets, and the person may go on in either version, so a read takes both: the 2.x list,
// plus the 1.x messages made after the newest message the two share. That cutoff is what keeps the rows the import
// dropped (a failed compaction, a subagent turn) and the ones 2.x's undo removed from coming back, since they sit
// before it. The cutoff is a seek: 1.x messages newest first, each probed in 2.x by its id, the first hit stops it, so
// it costs what the person typed in 1.x since, however long the session is. With no message shared at all, nothing
// older than 1.x's first message can be hidden by it, and every 1.x message counts (the import dropped them all, or 2.x
// removed them all and 1.x went on). Ties in time keep one order: 2.x first, then 1.x by id.
const SHARED_CUT_SQL = "SELECT m.id, m.time_created FROM message m WHERE m.session_id = ? AND EXISTS (SELECT 1 FROM session_message s WHERE s.id = m.id) ORDER BY m.time_created DESC, m.id DESC LIMIT 1";
const ONE_X_AFTER_SQL = "SELECT id, time_created, data FROM message WHERE session_id = ? AND (time_created, id) > (?, ?) ORDER BY time_created, id";
const ONE_X_ALL_SQL = "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id";
const PART_CHUNK = 400;

interface OneXRow { id: string; time_created: number; data: string }

function oneXAfterShared(db: OpencodeSql, sessionId: string, compactions: ReadonlySet<string>, opts: OpencodeReadOptions, used: number): { messages: OneXRow[]; parts: { message_id: string; id: string; data: string }[] } {
  const cut = db.query(SHARED_CUT_SQL).get(sessionId);
  const all: OneXRow[] = cut ? db.query(ONE_X_AFTER_SQL).all(sessionId, cut.time_created, cut.id) : db.query(ONE_X_ALL_SQL).all(sessionId);
  // A 1.x summary 2.x folded into its compaction message is that message already, under the id the summary had.
  const messages = all.filter((row) => {
    const info = parse(row.data);
    return !(info?.summary === true && typeof info.parentID === "string" && compactions.has(info.parentID));
  });
  const parts: { message_id: string; id: string; data: string }[] = [];
  for (let i = 0; i < messages.length; i += PART_CHUNK) {
    const ids = messages.slice(i, i + PART_CHUNK).map((row) => row.id);
    parts.push(...db.query(`SELECT message_id, id, data FROM part WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY message_id, id`).all(...ids));
  }
  const limits = opts.limits;
  if (limits) {
    const bytes = [...messages, ...parts].reduce((sum, row) => sum + Buffer.byteLength(row.data), used);
    if (messages.length > limits.rows || parts.length > limits.rows || bytes > limits.bytes) throw new Error(OPENCODE_LIMIT_ERROR);
  }
  return { messages, parts };
}

/** The time a converted row was made, for putting the 1.x messages among the 2.x ones. */
const madeAt = (row: { data: string }): number => {
  const created = parse(row.data)?.time?.created;
  return typeof created === "number" ? created : 0;
};

/** The 2.x rows with the 1.x ones among them by time (2.x first at a tie). */
function mergeByTime(v2: V1Rows, oneX: { messages: OneXRow[]; parts: V1Rows["partRows"] }): V1Rows {
  const messageRows: V1Rows["messageRows"] = [];
  let next = 0;
  for (const row of v2.messageRows) {
    const at = madeAt(row);
    while (next < oneX.messages.length && oneX.messages[next].time_created < at) messageRows.push(oneX.messages[next++]);
    messageRows.push(row);
  }
  while (next < oneX.messages.length) messageRows.push(oneX.messages[next++]);
  return { messageRows, partRows: [...v2.partRows, ...oneX.parts] };
}

/** One session as the `opencode export` JSON, from whichever table set holds it, or null when neither does. A session
 *  both hold reads merged. Throws OpencodeStoreUnreadableError for a database with neither set of tables. */
export function readOpencodeSession(db: OpencodeSql, sessionId: string, opts: OpencodeReadOptions): OpencodeSessionRead | null {
  const kind = opencodeStoreKind(db);
  if (kind === "neither") throw new OpencodeStoreUnreadableError();
  const source = opencodeSessionSource(db, sessionId, kind);
  if (source === null) return null;
  if (source === "v1") return readV1(db, sessionId, opts);

  const session = db.query("SELECT id, directory, title, version, project_id, slug, time_created, time_updated FROM session_v2 WHERE id = ?").get(sessionId) as SessionRow | undefined;
  if (!session) return null;
  const lineage = sessionLineage(db, "session_v2", sessionId);
  const hasParts = presentTables(db).has("session_part");
  const used = checkLimits(db, hasParts ? ["session_message", "session_part"] : ["session_message"], sessionId, opts.limits);
  const messages = db.query("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq").all(sessionId) as V2MessageRow[];
  const parts = hasParts ? db.query("SELECT message_id, ordinal, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(sessionId) as V2PartRow[] : [];
  const budget = { left: (opts.limits?.bytes ?? DEFAULT_MEDIA_BYTES) - used };
  const summaries = source === "both" ? legacySummaryIds(db, sessionId) : new Map<string, string>();
  const converted = convertV2Rows(messages, parts, mediaResolver(db, opts.dbPath, budget), summaries);
  const rows = source === "both"
    ? mergeByTime(converted, oneXAfterShared(db, sessionId, new Set(messages.filter((m) => m.type === "compaction").map((m) => m.id)), opts, used))
    : converted;
  return {
    source,
    directory: session.directory,
    title: session.title,
    parentId: lineage?.parent_id,
    agent: lineage?.agent,
    content: assembleOpencodeRows(session, rows.messageRows, rows.partRows, opts.strict),
  };
}

function readV1(db: OpencodeSql, sessionId: string, opts: OpencodeReadOptions): OpencodeSessionRead | null {
  const session = db.query("SELECT id, directory, title, version, project_id, slug, time_created, time_updated FROM session WHERE id = ?").get(sessionId) as SessionRow | undefined;
  if (!session) return null;
  checkLimits(db, ["message", "part"], sessionId, opts.limits);
  const messages = db.query("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id").all(sessionId);
  const parts = db.query("SELECT message_id, id, data FROM part WHERE session_id = ? ORDER BY message_id, id").all(sessionId);
  const lineage = sessionLineage(db, "session", sessionId);
  return {
    source: "v1",
    directory: session.directory,
    title: session.title,
    parentId: lineage?.parent_id,
    agent: lineage?.agent,
    content: messages.length === 0 ? null : assembleOpencodeRows(session, messages, parts, opts.strict),
  };
}

// ---- 4. opening the file and the poll entry point ----

/** Open the opencode DB read-only, or null if it doesn't exist yet. */
export function openOpencodeDb(dbPath: string): Database | null {
  if (!fs.existsSync(dbPath)) return null;
  try {
    // Loaded here and not at the top: the ingest worker imports this module and also runs under Node, which cannot
    // load a `bun:` specifier. Only the poll (Bun) opens a file through this function.
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    return new Database(dbPath, { readonly: true });
  } catch {
    return null;
  }
}

/**
 * One poll of the store: the global max(time_updated) across the session, message
 * and part tables of whichever generation the file holds (opencodeStoreKind above,
 * looked at on every poll), plus every session id that advanced past `watermark`.
 * Cheap on a warm cache; mapping a multi-gigabyte file under memory pressure is
 * what pins the daemon loop, which is why the watcher runs this on a worker thread.
 * A file with neither generation's tables answers `unreadable`, never an empty store.
 */
export function queryOpencodeDelta(dbPath: string, watermark: number): OpencodeDelta {
  const db = openOpencodeDb(dbPath);
  if (!db) return { globalMax: 0, sessionIds: [] };
  try {
    return queryOpencodeStoreDelta(db, watermark);
  } finally {
    db.close();
  }
}
