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
import { Database } from "bun:sqlite";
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

export function opencodeStoreKind(db: OpencodeSql): OpencodeStoreKind {
  const names = new Set(
    db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${V2_SESSIONS}','${V1_SESSIONS}')`)
      .all()
      .map((row: { name: string }) => row.name),
  );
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
  let lastTurnFailed = false;

  for (const row of messages) {
    const data = parse(row.data);
    if (!data) continue;
    const created = millis(data.time?.created) ?? row.time_created;
    if (row.type === "user") {
      lastTurnFailed = false;
      const bodies: Json[] = [];
      if (typeof data.text === "string" && data.text) bodies.push({ type: "text", text: data.text });
      for (const file of Array.isArray(data.files) ? data.files : []) {
        const image = file && typeof file === "object" ? mediaPart(file, resolve) : null;
        if (image) bodies.push(image);
      }
      push(row.id, { role: "user", time: { created } }, bodies);
    } else if (row.type === "assistant") {
      const stored = (byMessage.get(row.id) ?? []).flatMap((part) => {
        const body = parse(part.data);
        return body ? [{ type: part.type, ...body }] : [];
      });
      const inline = Array.isArray(data.content) ? data.content : [];
      // A message that is still retrying has not failed: its `error` (when set at all) is the attempt's, not the turn's.
      const failed = data.error && typeof data.error === "object" && !data.retry ? v1Error(data.error) : undefined;
      lastTurnFailed = !!failed;
      push(row.id, {
        role: "assistant",
        time: { created, ...(millis(data.time?.completed) !== undefined ? { completed: millis(data.time?.completed) } : {}) },
        ...(typeof data.model?.id === "string" ? { modelID: data.model.id } : {}),
        ...(typeof data.model?.providerID === "string" ? { providerID: data.model.providerID } : {}),
        ...(failed ? { error: failed } : {}),
      }, contentParts([...stored, ...inline], resolve));
    } else if (row.type === "compaction") {
      const id = legacySummaryIds.get(row.id) ?? row.id;
      if (data.status === "completed" && typeof data.summary === "string" && data.summary) {
        push(id, { role: "assistant", time: { created, completed: created } }, [{ type: "text", text: data.summary }]);
      } else if (data.status === "failed" && data.error && typeof data.error === "object") {
        push(id, { role: "assistant", time: { created, completed: created }, error: v1Error(data.error) }, []);
      }
    } else if (row.type === "idle") {
      // A turn that failed before any assistant message existed leaves its error here and nowhere else.
      if (data.outcome === "failed" && data.error && typeof data.error === "object" && !lastTurnFailed) {
        push(row.id, { role: "assistant", time: { created, completed: created }, error: v1Error(data.error) }, []);
      }
      lastTurnFailed = false;
    }
    // agent-switched, model-switched, location-switched, synthetic, system, skill, shell: not part of the transcript
  }
  return out;
}

// ---- 3. reading a session store ----
// Every read of an OpenCode session store, over either set of tables. The poll
// worker, the existence check, the cwd lookup, the profile store lists and the
// ingest worker all come here, so the 2.x/1.x decision (opencodeStoreKind above) is
// made in one place and on every call.
//
// A database holding both sets is an upgraded 1.x file: a session in `session_v2`
// reads from the 2.x tables, a session only in `session` reads from the old ones.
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
  if (hasV2(kind)) tables.push(["session_message", "session_id"], ["session_part", "session_id"], ["session_v2", "id"]);
  if (hasV1(kind)) tables.push(["message", "session_id"], ["part", "session_id"], ["session", "id"]);
  const globalMax = db.query(`SELECT MAX(mx) AS mx FROM (${tables.map(([t]) => maxOf(t)).join(" UNION ALL ")})`).get()?.mx ?? 0;
  if (globalMax <= watermark) return { globalMax, sessionIds: [] };
  const changed = db.query(
    `SELECT DISTINCT sid FROM (${tables.map(([t, col], i) => `SELECT ${col} AS sid FROM ${t} WHERE time_updated > ?${i + 1}`).join(" UNION ALL ")})`,
  ).all(...tables.map(() => watermark));
  return { globalMax, sessionIds: changed.map((row: { sid: string }) => row.sid) };
}

/** Which table set holds a session: 2.x wins when both do. null when neither does. */
export function opencodeSessionSource(db: OpencodeSql, sessionId: string, kind: OpencodeStoreKind = opencodeStoreKind(db)): "v2" | "v1" | null {
  if (hasV2(kind) && db.query("SELECT 1 FROM session_v2 WHERE id = ? LIMIT 1").get(sessionId) != null) return "v2";
  if (hasV1(kind) && db.query("SELECT 1 FROM session WHERE id = ? LIMIT 1").get(sessionId) != null) return "v1";
  return null;
}

export function opencodeSessionDirectory(db: OpencodeSql, sessionId: string): string | null | undefined {
  const source = opencodeSessionSource(db, sessionId);
  if (source === null) return undefined;
  return db.query(`SELECT directory FROM ${source === "v2" ? "session_v2" : "session"} WHERE id = ?`).get(sessionId)?.directory ?? undefined;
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
  source: "v2" | "v1";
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
      take(fs.statSync(file).size);
      return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
    } catch (error) {
      if (error instanceof Error && error.message === OPENCODE_LIMIT_ERROR) throw error;
      return null;
    }
  };
}

/** 1.x summary messages by the compaction message that started them (see convertV2Rows). */
function legacySummaryIds(db: OpencodeSql, sessionId: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const row of db.query("SELECT id, json_extract(data, '$.parentID') AS parent FROM message WHERE session_id = ? AND json_extract(data, '$.summary') = 1").all(sessionId)) {
    if (typeof row.parent === "string") ids.set(row.parent, row.id);
  }
  return ids;
}

/** One session as the `opencode export` JSON, from whichever table set holds it, or null when neither does. Throws
 *  OpencodeStoreUnreadableError for a database with neither set of tables. */
export function readOpencodeSession(db: OpencodeSql, sessionId: string, opts: OpencodeReadOptions): OpencodeSessionRead | null {
  const kind = opencodeStoreKind(db);
  if (kind === "neither") throw new OpencodeStoreUnreadableError();
  const source = opencodeSessionSource(db, sessionId, kind);
  if (source === null) return null;
  if (source === "v1") return readV1(db, sessionId, opts);

  const session = db.query("SELECT id, directory, title, version, project_id, slug, time_created, time_updated, parent_id, agent FROM session_v2 WHERE id = ?").get(sessionId) as (SessionRow & { parent_id: string | null; agent: string | null }) | undefined;
  if (!session) return null;
  const used = checkLimits(db, ["session_message", "session_part"], sessionId, opts.limits);
  const messages = db.query("SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq").all(sessionId) as V2MessageRow[];
  const parts = db.query("SELECT message_id, ordinal, type, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(sessionId) as V2PartRow[];
  const budget = { left: (opts.limits?.bytes ?? DEFAULT_MEDIA_BYTES) - used };
  const summaries = hasV1(kind) ? legacySummaryIds(db, sessionId) : new Map<string, string>();
  const rows = convertV2Rows(messages, parts, mediaResolver(db, opts.dbPath, budget), summaries);
  return {
    source,
    directory: session.directory,
    title: session.title,
    parentId: session.parent_id,
    agent: session.agent,
    content: assembleOpencodeRows(session, rows.messageRows, rows.partRows, opts.strict),
  };
}

function readV1(db: OpencodeSql, sessionId: string, opts: OpencodeReadOptions): OpencodeSessionRead | null {
  const session = db.query("SELECT id, directory, title, version, project_id, slug, time_created, time_updated FROM session WHERE id = ?").get(sessionId) as SessionRow | undefined;
  if (!session) return null;
  checkLimits(db, ["message", "part"], sessionId, opts.limits);
  const messages = db.query("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id").all(sessionId);
  const parts = db.query("SELECT message_id, id, data FROM part WHERE session_id = ? ORDER BY message_id, id").all(sessionId);
  const columns = new Set(db.query("PRAGMA table_info(session)").all().map((row: { name: string }) => row.name));
  const lineage = columns.has("parent_id") && columns.has("agent") ? db.query("SELECT parent_id, agent FROM session WHERE id = ?").get(sessionId) : undefined;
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
