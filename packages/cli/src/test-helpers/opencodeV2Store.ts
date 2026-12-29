// Fixture stores for the OpenCode readers. NOT recorded sessions and not sanitized real ones: there is no real 2.x
// session on the machine these tests were written on, and OpenCode may not be run there. What is real is the
// SCHEMA: the CREATE statements below are copied verbatim from OpenCode's own source
//   sst/opencode v2.5.1 (d98c6c183c72d0f9aa66108721b2a27c04936df2), packages/core/src/database/schema.gen.ts
// (the three session tables are identical at v2.6.6, bd15a6c20e7fc1af357e209f5627f184e644c40c), keeping the tables
// the readers touch and the indexes on them. Row contents are written by hand to the shapes in
//   packages/schema/src/session-message.ts, packages/core/src/session/{sql,stored,history,projector}.ts
// and the 1.x -> 2.x copy rules in packages/core/src/database/v1-migration.bun.ts (the import keeps a message's id and
// its time_updated). The 1.x tables are the ones opencodeStorage.test.ts has always built.
import type { Database } from "bun:sqlite";

export const OPENCODE_V2_DDL: string[] = [
  `CREATE TABLE \`blob_v2\` (
  \`id\` text PRIMARY KEY,
  \`session_id\` text,
  \`hash\` text NOT NULL,
  \`mime\` text NOT NULL,
  \`bytes\` integer NOT NULL,
  \`name\` text,
  \`width\` integer,
  \`height\` integer,
  \`duration_ms\` integer,
  \`metadata\` text,
  \`time_created\` integer NOT NULL,
  \`time_updated\` integer NOT NULL
);`,
  `CREATE TABLE \`blob\` (
  \`hash\` text PRIMARY KEY,
  \`mime\` text NOT NULL,
  \`bytes\` integer NOT NULL,
  \`width\` integer,
  \`height\` integer,
  \`data\` blob NOT NULL,
  \`time_created\` integer NOT NULL
);`,
  `CREATE TABLE \`session_message\` (
  \`id\` text PRIMARY KEY,
  \`session_id\` text NOT NULL,
  \`type\` text NOT NULL,
  \`seq\` integer NOT NULL,
  \`time_created\` integer NOT NULL,
  \`time_updated\` integer NOT NULL,
  \`data\` text NOT NULL,
  CONSTRAINT \`fk_session_message_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
);`,
  `CREATE TABLE \`session_part\` (
  \`message_id\` text NOT NULL,
  \`session_id\` text NOT NULL,
  \`ordinal\` integer NOT NULL,
  \`type\` text NOT NULL,
  \`call_id\` text,
  \`time_created\` integer NOT NULL,
  \`time_updated\` integer NOT NULL,
  \`data\` text NOT NULL,
  CONSTRAINT \`session_part_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
  CONSTRAINT \`fk_session_part_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE,
  CONSTRAINT \`fk_session_part_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
);`,
  `CREATE TABLE \`session_v2\` (
  \`id\` text PRIMARY KEY,
  \`project_id\` text NOT NULL,
  \`workspace_id\` text,
  \`parent_id\` text,
  \`fork_session_id\` text,
  \`fork_boundary\` text,
  \`slug\` text NOT NULL,
  \`directory\` text NOT NULL,
  \`path\` text,
  \`title\` text,
  \`version\` text NOT NULL,
  \`share_url\` text,
  \`summary_additions\` integer,
  \`summary_deletions\` integer,
  \`summary_files\` integer,
  \`summary_diffs\` text,
  \`metadata\` text,
  \`cost\` real DEFAULT 0 NOT NULL,
  \`tokens_input\` integer DEFAULT 0 NOT NULL,
  \`tokens_output\` integer DEFAULT 0 NOT NULL,
  \`tokens_reasoning\` integer DEFAULT 0 NOT NULL,
  \`tokens_cache_read\` integer DEFAULT 0 NOT NULL,
  \`tokens_cache_write\` integer DEFAULT 0 NOT NULL,
  \`revert\` text,
  \`permission\` text,
  \`agent\` text,
  \`model\` text,
  \`time_created\` integer NOT NULL,
  \`time_updated\` integer NOT NULL,
  \`time_busy\` integer,
  \`time_idle\` integer,
  \`time_viewed\` integer,
  \`idle_outcome\` text,
  \`time_compacting\` integer,
  \`time_archived\` integer,
  \`time_suspended\` integer,
  \`resume_attempts\` integer DEFAULT 0 NOT NULL,
  CONSTRAINT \`fk_session_v2_project_id_project_id_fk\` FOREIGN KEY (\`project_id\`) REFERENCES \`project\`(\`id\`) ON DELETE CASCADE
);`,
  `CREATE INDEX \`blob_v2_hash_idx\` ON \`blob_v2\` (\`hash\`);`,
  `CREATE INDEX \`blob_v2_session_idx\` ON \`blob_v2\` (\`session_id\`,\`time_created\`) WHERE "blob_v2"."session_id" is not null;`,
  `CREATE UNIQUE INDEX \`session_message_session_seq_idx\` ON \`session_message\` (\`session_id\`,\`seq\`);`,
  `CREATE INDEX \`session_message_session_type_seq_idx\` ON \`session_message\` (\`session_id\`,\`type\`,\`seq\`);`,
  `CREATE INDEX \`session_message_session_time_created_id_idx\` ON \`session_message\` (\`session_id\`,\`time_created\`,\`id\`);`,
  `CREATE INDEX \`session_message_time_created_idx\` ON \`session_message\` (\`time_created\`);`,
  `CREATE INDEX \`session_part_session_message_idx\` ON \`session_part\` (\`session_id\`,\`message_id\`,\`ordinal\`);`,
  `CREATE INDEX \`session_v2_project_idx\` ON \`session_v2\` (\`project_id\`);`,
  `CREATE INDEX \`session_v2_workspace_idx\` ON \`session_v2\` (\`workspace_id\`);`,
  `CREATE INDEX \`session_v2_parent_time_updated_idx\` ON \`session_v2\` (\`parent_id\`,\`time_updated\`);`,
  `CREATE INDEX \`session_v2_time_suspended_idx\` ON \`session_v2\` (\`time_suspended\`) WHERE "session_v2"."time_suspended" is not null;`
];

export const OPENCODE_V1_DDL =
  "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, agent TEXT, directory TEXT, title TEXT, version TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);" +
  "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);" +
  "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);" +
  // the indexes 1.x has on them, from the same source's migrations 20260127222353 (part_session_idx) and
  // 20260312043431 (message_session_time_created_id_idx, part_message_id_id_idx)
  "CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);" +
  "CREATE INDEX part_message_id_id_idx ON part (message_id, id);" +
  "CREATE INDEX part_session_idx ON part (session_id);";

// Every statement is its own disk commit unless they share a transaction, and a test file builds dozens of stores: on a
// busy machine the commits alone ran a file past its timeout. The stores are scratch files, so none of it needs to
// survive a crash. Test helper only.
function createTables(db: Database, statements: string[]): void {
  db.run("PRAGMA synchronous = OFF");
  db.transaction(() => { for (const statement of statements) db.run(statement); })();
}

export function createV2Store(db: Database): void {
  createTables(db, OPENCODE_V2_DDL);
}

/** A 2.x store as it was between migration 20260804233008 (session_v2, session_message) and 20261029002625
 *  (session_part): assistant content is inline in `session_message.data` and the part table does not exist yet. */
export function createEarlyV2Store(db: Database): void {
  createTables(db, OPENCODE_V2_DDL.filter((statement) => !statement.includes("session_part")));
}

export function createV1Store(db: Database): void {
  createTables(db, [OPENCODE_V1_DDL]);
}

export function addV2Session(db: Database, s: { id: string; directory?: string; title?: string | null; parent_id?: string | null; agent?: string | null; created?: number; updated?: number }): void {
  db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, parent_id, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(s.id, "global", "slug", s.directory ?? "/work/x", s.title ?? null, "2.6.6", s.parent_id ?? null, s.agent ?? null, s.created ?? 1000, s.updated ?? s.created ?? 1000);
}

/** A `session_message` row: `data` is the message without its id and type, as the projector stores it. */
export function addV2Message(db: Database, m: { id: string; session: string; type: string; seq: number; data: Record<string, unknown>; created?: number; updated?: number }): void {
  const created = m.created ?? 1000 + m.seq;
  db.query("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)")
    .run(m.id, m.session, m.type, m.seq, created, m.updated ?? created, JSON.stringify(m.data));
}

/** A `session_part` row: `data` is the assistant content part with its own `type`. */
export function addV2Part(db: Database, p: { message: string; session: string; ordinal: number; data: { type: string } & Record<string, unknown>; updated?: number }): void {
  const callId = p.data.type === "tool" ? (p.data.id as string) : null;
  db.query("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?,?)")
    .run(p.message, p.session, p.ordinal, p.data.type, callId, p.updated ?? 1000, p.updated ?? 1000, JSON.stringify(p.data));
}

/** A 1.x message with one text part. `synthetic` marks the part the way 1.x did (the user message holds nothing else). */
export function addV1Message(db: Database, m: { id: string; session: string; role: "user" | "assistant"; text: string; at: number; synthetic?: boolean }): void {
  db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)")
    .run(m.id, m.session, m.at, m.at, JSON.stringify({ role: m.role, time: { created: m.at, ...(m.role === "assistant" ? { completed: m.at } : {}) } }));
  db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)")
    .run("prt_" + m.id, m.id, m.session, m.at, m.at, JSON.stringify({ type: "text", text: m.text, ...(m.synthetic ? { synthetic: true } : {}) }));
}

/** A message as the 1.x tables hold it and as the transcript shows it. */
export type TextMessage = { id: string; role: "user" | "assistant"; text: string; at: number; synthetic?: boolean };

/** One 2.x text message, from a 1.x one or a new one: a user message holds the text, an assistant message a text part,
 *  and a synthetic-only user message is a `synthetic` message under the same id, which the transcript does not show. */
export function addV2Text(db: Database, session: string, m: TextMessage, seq: number): void {
  if (m.synthetic) addV2Message(db, { id: m.id, session, type: "synthetic", seq, created: m.at, data: { text: m.text, time: { created: m.at } } });
  else if (m.role === "user") addV2Message(db, { id: m.id, session, type: "user", seq, created: m.at, data: { text: m.text, time: { created: m.at } } });
  else {
    addV2Message(db, { id: m.id, session, type: "assistant", seq, created: m.at, data: { agent: "build", model: { id: "m", providerID: "p" }, content: [], time: { created: m.at, completed: m.at } } });
    addV2Part(db, { message: m.id, session, ordinal: 0, updated: m.at, data: { type: "text", text: m.text } });
  }
}

/** What the 2.x import makes of a 1.x session: the same ids and times, messages in order, synthetic-only ones moved
 *  to another type. Returns the next free `seq`. */
export function importV1Session(db: Database, s: { id: string; directory?: string; title?: string }, messages: TextMessage[]): number {
  const times = messages.map((m) => m.at);
  addV2Session(db, { id: s.id, directory: s.directory, title: s.title, created: Math.min(...times), updated: Math.max(...times) });
  messages.forEach((m, seq) => addV2Text(db, s.id, m, seq));
  return messages.length;
}
