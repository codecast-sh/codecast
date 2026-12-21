// Every table that can name a session is accounted for by the temporary-session delete: purged with it, scrubbed,
// a trace that makes the session permanent, or kept with a reason. The walk reads the schema's own validators, so a
// new column that holds a conversation id (in an array or an object too) or a session id string fails here until
// someone decides what the delete does about it.
import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { temporaryPlan } from "./lib/temporaryPurge";
import { TEMPORARY_KEPT, TEMPORARY_SCRUBBED, TEMPORARY_TRACES } from "./lib/temporaryTables";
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

/** Top-level string fields (or arrays of strings) named for a session id. */
function sessionIdFields(table: any): string[] {
  const hit: string[] = [];
  for (const [k, f] of Object.entries<any>(table.validator.fields ?? {})) {
    if (!/(^|_)session_ids?$/.test(k)) continue;
    const kinds = (f.kind === "union" ? f.members : [f]).map((m: any) => (m.kind === "array" ? m.element.kind : m.kind));
    if (kinds.includes("string")) hit.push(k);
  }
  return hit;
}

const named = Object.entries(tables).flatMap(([name, t]) => {
  const conv: string[] = [];
  conversationFields(t.validator, "", conv);
  const sessions = sessionIdFields(t);
  const indexed = t.indexes.filter((i: any) => /conversation|session_id/.test(i.fields[0])).map((i: any) => i.indexDescriptor);
  return conv.length || sessions.length || indexed.length ? [{ name, conv, sessions, indexed }] : [];
});

const purged = new Set<string>();
const walk = (n: PurgeNode) => { purged.add(n.table); n.children?.forEach(walk); };
temporaryPlan(["a-session-id"]).forEach(walk);

describe("every table that names a session", () => {
  test("the walk finds the ones it should (a sanity check on the guard itself)", () => {
    const names = new Set(named.map((n) => n.name));
    for (const t of ["messages", "notifications", "project_memory", "day_timelines", "digests", "stable_context_spool", "mcp_calls", "chat_messages", "plans", "tasks", "commits", "bookmarks"]) expect(names.has(t)).toBe(true);
    expect(named.find((n) => n.name === "project_memory")!.conv).toEqual(["conversation_ids[]"]);
    expect(named.find((n) => n.name === "day_timelines")!.conv).toEqual(["events[].session_id"]);
    expect(named.find((n) => n.name === "stable_context_spool")!.sessions).toEqual(["session_id"]);
  });

  test("is deleted with the session, scrubbed, a trace, or kept on purpose", () => {
    const missing = named.filter((n) => !purged.has(n.name) && !(n.name in TEMPORARY_TRACES) && !(n.name in TEMPORARY_SCRUBBED) && !(n.name in TEMPORARY_KEPT)).map((n) => `${n.name} (${[...n.conv, ...n.sessions].join(", ") || n.indexed.join(", ")})`);
    expect(missing).toEqual([]);
  });

  test("a trace is never also purged, except a table whose own delivered rows are content", () => {
    expect(Object.keys(TEMPORARY_TRACES).filter((t) => purged.has(t))).toEqual(["pending_messages"]);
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
