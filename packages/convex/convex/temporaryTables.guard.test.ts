// Every table that can name a session is accounted for by the temporary-session delete: purged with it, scrubbed,
// a trace that makes the session permanent, or kept with a reason. The walk reads the schema's own validators, so a
// new column that holds a conversation id (in an array or an object too) or a session id string fails here until
// someone decides what the delete does about it.
import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { temporaryPlan } from "./lib/temporaryPurge";
import { TEMPORARY_KEPT, TEMPORARY_SCRUBBED, TEMPORARY_TRACES } from "./lib/temporaryTables";
import { TRACE_FIELDS } from "./lib/temporaryFields";
import type { PurgeNode } from "./lib/purgeTree";

const tables = (schema as any).tables as Record<string, any>;

/** Field paths that hold a conversation id, at any depth (arrays, objects, unions). */
function conversationFields(v: any, path: string, out: string[]): void {
  if (!v) return;
  switch (v.kind) {
    case "id": if (v.tableName === "conversations") out.push(path); break;
    case "array": conversationFields(v.element, `${path}[]`, out); break;
    case "object": for (const [k, f] of Object.entries<any>(v.fields)) conversationFields(f, path ? `${path}.${k}` : k, out); break;
    case "union": for (const m of v.members) conversationFields(m, path, out); break;
    case "record": conversationFields(v.values, `${path}{}`, out); break;
  }
}

/** String fields (or arrays of strings) named for a session or conversation, at any depth: a top-level `session_id`, a
 *  `current_conversation_id`, `culprit_session`, `metadata.session_id`, `asks[].conversation_id`. */
const NAMES_A_SESSION = /(^|_)(conversation|session)(_ids?)?$/;
function sessionIdFields(v: any, path: string, key: string, out: string[]): void {
  if (!v) return;
  switch (v.kind) {
    case "string": if (NAMES_A_SESSION.test(key)) out.push(path); break;
    case "array": sessionIdFields(v.element, `${path}[]`, key, out); break;
    case "object": for (const [k, f] of Object.entries<any>(v.fields)) sessionIdFields(f, path ? `${path}.${k}` : k, k, out); break;
    case "union": for (const m of v.members) sessionIdFields(m, path, key, out); break;
    case "record": sessionIdFields(v.values, `${path}{}`, key, out); break;
  }
}

/** The literals a validator can hold, through unions and optionals. */
function literals(v: any, out: unknown[] = []): unknown[] {
  if (!v) return out;
  if (v.kind === "literal") out.push(v.value);
  if (v.kind === "union") for (const m of v.members) literals(m, out);
  return out;
}

/** A table whose generic `entity_id` string can hold a conversation: its `entity_type` lists "conversation" (or "conversations").
 *  The id is a plain string beside a type, so neither the id walk nor the name regex above sees it. */
const entityFields = (t: any): string[] => {
  const fields = t.validator.fields ?? {};
  const types = literals(fields.entity_type);
  return fields.entity_id && (types.includes("conversation") || types.includes("conversations")) ? ["entity_id"] : [];
};

const named = Object.entries(tables).flatMap(([name, t]) => {
  const conv: string[] = [];
  conversationFields(t.validator, "", conv);
  const sessions: string[] = [];
  sessionIdFields(t.validator, "", "", sessions);
  sessions.push(...entityFields(t));
  const indexed = t.indexes.filter((i: any) => /conversation|session_id/.test(i.fields[0])).map((i: any) => i.indexDescriptor);
  return conv.length || sessions.length || indexed.length ? [{ name, conv, sessions, indexed }] : [];
});

const purged = new Set<string>();
// The fields the purge plan finds a table's rows by: the others on the same table can still name a session.
const purgedBy = new Map<string, Set<string>>();
const walk = (n: PurgeNode) => {
  purged.add(n.table);
  const used = purgedBy.get(n.table) ?? new Set<string>();
  used.add(n.field);
  if (n.then) used.add(n.then.field);
  purgedBy.set(n.table, used);
  n.children?.forEach(walk);
};
temporaryPlan(["a-session-id"]).forEach(walk);

describe("every table that names a session", () => {
  test("the walk finds the ones it should (a sanity check on the guard itself)", () => {
    const names = new Set(named.map((n) => n.name));
    for (const t of ["messages", "notifications", "project_memory", "day_timelines", "digests", "stable_context_spool", "mcp_calls", "chat_messages", "plans", "tasks", "commits", "bookmarks"]) expect(names.has(t)).toBe(true);
    expect(named.find((n) => n.name === "project_memory")!.conv).toEqual(["conversation_ids[]"]);
    expect(named.find((n) => n.name === "day_timelines")!.conv).toEqual(["events[].session_id"]);
    expect(named.find((n) => n.name === "stable_context_spool")!.sessions).toEqual(["session_id"]);
    // Nested and string-typed ones, which a walk of top-level fields misses.
    expect(named.find((n) => n.name === "daemon_logs")!.sessions).toContain("metadata.session_id");
    expect(named.find((n) => n.name === "client_state")!.sessions).toContain("current_conversation_id");
    expect(named.find((n) => n.name === "checkouts")!.sessions).toContain("asks[].conversation_id");
    expect(named.find((n) => n.name === "main_reds")!.sessions).toContain("payload.culprit_session");
    // A generic entity_id beside an entity_type that can be a conversation.
    for (const t of ["entity_subscriptions", "notifications", "change_log", "sync_actions"]) expect(named.find((n) => n.name === t)!.sessions).toContain("entity_id");
    expect(named.find((n) => n.name === "entity_conversations")!.sessions).not.toContain("entity_id");
  });

  test("is deleted with the session, scrubbed, a trace, or kept on purpose", () => {
    const missing = named.filter((n) => !purged.has(n.name) && !(n.name in TEMPORARY_TRACES) && !(n.name in TEMPORARY_SCRUBBED) && !(n.name in TEMPORARY_KEPT)).map((n) => `${n.name} (${[...n.conv, ...n.sessions].join(", ") || n.indexed.join(", ")})`);
    expect(missing).toEqual([]);
  });

  test("a trace is never also purged, except a table whose own delivered rows are content, old suggested decision rows and the runner's own owner and grant rows", () => {
    expect(Object.keys(TEMPORARY_TRACES).filter((t) => purged.has(t)).sort()).toEqual(["conversation_read_grants", "pending_messages", "session_decisions", "session_owners"]);
  });

  test("a table is in one list only", () => {
    const lists = [TEMPORARY_TRACES, TEMPORARY_SCRUBBED, TEMPORARY_KEPT];
    const twice = Object.keys(tables).filter((t) => lists.filter((l) => t in l).length + (purged.has(t) && !(t in TEMPORARY_TRACES) ? 1 : 0) > 1);
    expect(twice).toEqual([]);
  });

  test("every listed table is a real one, and every kept one has a reason", () => {
    const listed = [...Object.keys(TEMPORARY_TRACES), ...Object.keys(TEMPORARY_SCRUBBED), ...Object.keys(TEMPORARY_KEPT), ...purged];
    expect(listed.filter((t) => !tables[t])).toEqual([]);
    expect(Object.entries(TEMPORARY_KEPT).filter(([, why]) => why.trim().length < 12)).toEqual([]);
  });

  test("a trace that no index can find is caught where it is written, and says so", () => {
    expect(Object.entries(TEMPORARY_TRACES).filter(([, t]) => !t.index && !t.write)).toEqual([]);
  });
});

// A table-level list cannot see a second column that names a session on a table already listed, which is how a pointer in an
// unclassified field got through (an error group's fix session, a handoff, a workflow's primary session). Every field that
// can hold a session id on a trace table, and every extra one on a purged table, is decided in lib/temporaryFields.ts.
describe("every field that names a session", () => {
  const fieldsOf = (n: { name: string; conv: string[]; sessions: string[] }) => [...new Set([...n.conv, ...n.sessions])].map((f) => `${n.name}.${f}`);
  const wanted = named.flatMap((n) => {
    if (n.name in TEMPORARY_TRACES) return fieldsOf(n);
    const used = purgedBy.get(n.name);
    return used ? fieldsOf(n).filter((k) => !used.has(k.slice(n.name.length + 1))) : [];
  });

  test("is classified, so a new column that can point at a session fails here until someone decides", () => {
    expect(wanted.length).toBeGreaterThan(80);
    expect(wanted.filter((k) => !(k in TRACE_FIELDS))).toEqual([]);
  });

  test("the four pointers a table-level list missed are classified as found", () => {
    for (const k of ["event_groups.fix_conversation_id", "conversations.handed_off_from_conversation_id", "workflow_runs.primary_conversation_id", "chat_messages.bound_session_id"]) expect(TRACE_FIELDS[k]).toMatch(/^found:/);
  });

  test("every classified field is a real one, with a prefix that says what it is", () => {
    const real = new Set(named.flatMap(fieldsOf));
    expect(Object.keys(TRACE_FIELDS).filter((k) => !real.has(k))).toEqual([]);
    expect(Object.entries(TRACE_FIELDS).filter(([, why]) => !/^(found|purged|away|open): .{8,}/.test(why))).toEqual([]);
  });
});
