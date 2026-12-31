// Shared fixtures for the temporary-session suites: rows made from the schema's own validators, a world with a
// person and a mate on one team, a session marked temporary through the person's own mutation, and a sweep that
// runs every page and purge it schedules.
import { setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import type { PurgeNode } from "./lib/purgeTree";
import { revOf } from "./lib/temporaryPress";
import { pressTail } from "./lib/temporaryTail";

setDefaultTimeout(240_000);
export const tables = (schema as any).tables as Record<string, any>;
export const HOUR = 3_600_000;

async function valueFor(ctx: any, val: any, made: Map<string, any>, depth: number): Promise<unknown> {
  switch (val.kind) {
    case "string": return "x";
    case "float64": case "number": return 1;
    case "int64": case "bigint": return 1n;
    case "boolean": return false;
    case "null": return null;
    case "any": return {};
    case "bytes": return new ArrayBuffer(1);
    case "literal": return val.value;
    case "union": return valueFor(ctx, val.members[0], made, depth);
    case "array": return [];
    case "record": return {};
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, f] of Object.entries<any>(val.fields)) if (f.isOptional !== "optional") out[k] = await valueFor(ctx, f, made, depth);
      return out;
    }
    case "id": {
      if (val.tableName === "_storage") return ctx.storage.store(new Blob(["x"]));
      if (!made.has(val.tableName)) {
        if (depth > 4) throw new Error(`reference chain too deep at ${val.tableName}`);
        made.set(val.tableName, await row(ctx, val.tableName, {}, made, depth + 1));
      }
      return made.get(val.tableName);
    }
    default: throw new Error(`no fixture for validator kind ${val.kind}`);
  }
}

export async function row(ctx: any, table: string, fields: Record<string, unknown>, made = new Map<string, any>(), depth = 0): Promise<any> {
  const doc: Record<string, unknown> = {};
  for (const [k, f] of Object.entries<any>(tables[table].validator.fields)) {
    if (k in fields) doc[k] = fields[k];
    else if (f.isOptional !== "optional") doc[k] = await valueFor(ctx, f, made, depth);
  }
  return ctx.db.insert(table, doc);
}

export type Seeded = { table: string; id: string };
export async function seedTree(ctx: any, nodes: ReadonlyArray<PurgeNode>, parent: any, made: Map<string, any>, out: Seeded[], defaults: Record<string, Record<string, unknown>> = {}): Promise<void> {
  for (const node of nodes) {
    const value = node.value(parent);
    if (value === undefined || value === null) continue;
    const second = node.then ? node.then.value(parent) : undefined;
    const id = await row(ctx, node.table, { ...(defaults[node.table] ?? {}), [node.field]: value, ...(node.then ? { [node.then.field]: second } : {}) }, made);
    out.push({ table: node.table, id: String(id) });
    if (node.children) await seedTree(ctx, node.children, await ctx.db.get(id), made, out, defaults);
  }
}

export async function setup() {
  const t = convexTest(schema, allModules);
  const { me, mate, team } = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@x.dev" } as any);
    const mate = await ctx.db.insert("users", { name: "Mate", email: "mate@x.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: mate, team_id: team, role: "member", joined_at: 1 } as any);
    return { me, mate, team };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  return { t, me, mate, team, as };
}
export type World = Awaited<ReturnType<typeof setup>>;

/** A session idle for `idleMs`, marked temporary through the person's own mutation (`markedNow`: the mark stays at this instant, as for a session idle before it was marked). */
export async function temporary(w: World, idleMs: number, extra: Record<string, unknown> = {}, opts: { markedNow?: boolean } = {}): Promise<Id<"conversations">> {
  const conv: Id<"conversations"> = await w.t.run((ctx: any) =>
    ctx.db.insert("conversations", {
      user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1,
      updated_at: Date.now() - idleMs, message_count: 3, status: "active", is_private: true, team_visibility: "private", title: "One-off question", ...extra,
    }),
  );
  await w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
  // The idle clock starts no earlier than the mark, so a session that "sat idle for idleMs" was marked that long ago.
  if (!opts.markedNow) await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(r._id, { created_at: Date.now() - idleMs }); });
  return conv;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One sweep, and every page and purge it schedules. */
export async function sweep(t: any) {
  await t.mutation(internal.sessionDelete.sweepTemporary, {});
  for (let i = 0; i < 25; i++) { await sleep(10); await t.finishInProgressScheduledFunctions(); }
}
export const rowOf = (t: any, conv: Id<"conversations">) =>
  t.run((ctx: any) => ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first());
export const convOf = (t: any, conv: Id<"conversations">) => t.run((ctx: any) => ctx.db.get(conv));
export const phase = async (t: any, conv: Id<"conversations">) => (await rowOf(t, conv))?.phase;
export const live = (w: World, conv: Id<"conversations">, status: string, ageMs = 5_000) =>
  w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "s", conversation_id: conv, user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now() - ageMs, agent_status: status }));

/** Every temporary row's day is up. The mark moves to after the rows the test wrote so far: they stand for what existed when the
 *  session was marked, which the delete's check reads (a row written after the mark is the write hooks' business, not the check's). */
export const due = (t: any) =>
  t.run(async (ctx: any) => { for (const r of await ctx.db.query("temporary_sessions").collect()) await ctx.db.patch(r._id, { delete_at: Date.now() - 1000, created_at: Date.now() + 60_000 }); });

/** What a window names in its press: the row's revision, and the message count, transcript revision and signature of the server's own
 *  read of the end of the session (sessionDelete.readForPress), as the dialog's press carries them. */
export async function seen(w: World, conv: unknown): Promise<{ rev: number | null; messages: number; transcript: number; tail: string | null }> {
  return w.t.run(async (ctx: any) => {
    const c = await ctx.db.get(conv);
    const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first();
    // A stub id is no conversation yet: it has nothing to read.
    const signature = c ? (await pressTail(ctx, c)).signature : null;
    return { rev: r ? revOf(r) : null, messages: c?.message_count ?? 0, transcript: c?.transcript_revision ?? 0, tail: signature };
  });
}
const seqs = new Map<string, number>();
/** A press that saw the session as it is now, from a window (one per page load: its seq goes 1, 2, 3 per session). */
export async function pressNow(w: World, conv: unknown, over: Record<string, unknown> = {}, window = "win-A") {
  const key = `${window}:${String(conv)}`;
  const seq = (seqs.get(key) ?? 0) + 1;
  seqs.set(key, seq);
  // `at` is the press made just now, on the server's clock (a test has one): a Delete now older than PRESS_MAX_AGE_MS is refused.
  return { window, seq, ...(await seen(w, conv)), at: Date.now(), ...over };
}
/** Delete now and Make temporary as a window that looks at the session right now presses them. */
export const deleteNow = async (w: World, conv: unknown, window?: string) => w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv as any, press: await pressNow(w, conv, {}, window) as any });
export const markNow = async (w: World, conv: unknown, window?: string) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv as any, press: await pressNow(w, conv, {}, window) as any });

/** The session ids a conversation left, as recorded (left_session_ids), sorted. */
export const leftIds = async (t: any, conv: Id<"conversations">): Promise<string[]> =>
  (await t.run((ctx: any) => ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", String(conv))).collect())).map((r: any) => r.session_id).sort();

/** An api token of a person, for the mutations the daemon calls. */
export const token = async (w: World, user: any = w.me, seed = "7") => {
  const t = seed.repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};
export const plain = (w: World, id: string, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: id, started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", ...extra }));
export const relink = (w: World, tok: string, conv: any, id: string) => w.t.mutation(api.conversations.updateSessionId, { api_token: tok, conversation_id: conv, session_id: id } as any);
export const listPages = async (w: World, user: any = w.me): Promise<any[]> => {
  const out: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const page: any = await w.as(user).query(api.sessionDelete.temporaryTombstones, { limit: 500, ...(cursor ? { cursor } : {}) } as any);
    out.push(...page.deleted);
    cursor = page.next;
    if (!cursor) return out;
  }
  throw new Error("never ended");
};
