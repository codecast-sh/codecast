// The name a teammate's direct send is signed with in the session's queue: a chosen name or a GitHub login, and
// "a teammate" when they have shown neither. Never the part before their address's @, nor the address.
import { describe, expect, test } from "bun:test";
import { performSessionSend } from "./pendingMessages";

type Rec = Record<string, any>;

function createDb(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed)) tables[table] = rows.map((r) => ({ ...r }));
  const allRows = () => Object.values(tables).flat();
  const db = {
    async get(id: string) { return allRows().find((r) => r._id === id) ?? null; },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      (tables[table] ??= []).push({ _id, ...doc });
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      Object.assign(row, patch);
    },
    query(table: string) {
      const constraints: Array<{ field: string; op: "eq" | "gt"; val: any }> = [];
      const q: any = {
        eq(field: string, val: any) { constraints.push({ field, op: "eq", val }); return q; },
        gt(field: string, val: any) { constraints.push({ field, op: "gt", val }); return q; },
      };
      const run = () => (tables[table] ?? []).filter((r) =>
        constraints.every((c) => c.op === "eq" ? String(r[c.field]) === String(c.val) : (r[c.field] ?? -Infinity) > c.val));
      const chain = {
        withIndex(_name: string, builder: (q: any) => unknown) { builder(q); return chain; },
        filter(_fn: any) { return chain; },
        async collect() { return run(); },
        async first() { return run()[0] ?? null; },
        async take(n: number) { return run().slice(0, n); },
      };
      return chain;
    },
  };
  return { ctx: { db }, tables };
}

const ADDRESS = "mia.cole@acme.dev";
const kinds: Array<[string, Record<string, unknown>, string]> = [
  ["a name", { name: "Mia Cole" }, "Mia Cole"],
  ["only a GitHub login", { github_username: "miacole" }, "miacole"],
  ["only an address", {}, "a teammate"],
  ["an address as their name", { name: ADDRESS }, "a teammate"],
];

function world(sender: Rec) {
  const now = Date.now();
  return createDb({
    users: [{ _id: "uAlice", email: ADDRESS, ...sender }, { _id: "uBob" }],
    teams: [{ _id: "tA" }],
    team_memberships: [
      { _id: "mAlice", user_id: "uAlice", team_id: "tA", visibility: "full" },
      { _id: "mBob", user_id: "uBob", team_id: "tA", visibility: "full" },
    ],
    conversations: [{ _id: "convBob", user_id: "uBob", team_id: "tA", short_id: "jxbob01", session_id: "sess-bob", is_private: false, status: "active" }],
    managed_sessions: [{ _id: "msBob", user_id: "uBob", conversation_id: "convBob", session_id: "sess-bob", last_heartbeat: now - 5_000, agent_status: "idle" }],
    pending_messages: [],
  });
}

describe("a teammate's direct send is signed without any part of their address", () => {
  for (const hidden of [false, true]) {
    for (const [label, person, expected] of kinds) {
      test(`${label}, ${hidden ? "hidden" : "not hidden"}`, async () => {
        const { ctx, tables } = world({ ...person, ...(hidden ? { hide_email: true } : {}) });
        await performSessionSend(ctx as any, "uAlice" as any, { to: "jxbob01", body: "hello", direct: true });
        const content = tables.pending_messages[0].content as string;
        expect(content).toContain(`from="${expected}"`);
        expect(content).not.toMatch(/mia\.cole|acme/);
      });
    }
  }
});
