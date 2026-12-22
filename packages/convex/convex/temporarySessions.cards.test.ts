// Review item 1: a `cast decide` card (session_decisions) is a trace. A temporary session that holds one is permanent, and
// the delete never takes the card (or the inbox row pointing at it) away.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { TEMPORARY_TRACES } from "./lib/temporaryTables";
import { HOUR, convOf, phase, row, rowOf, setup, sweep, temporary, due } from "./temporarySessions.testkit";

const card = (w: any, conv: any, status: string, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => row(ctx, "session_decisions", { conversation_id: conv, user_id: w.me, status, ...extra }));
const exists = (w: any, id: any) => w.t.run(async (ctx: any) => !!(await ctx.db.get(id)));

describe("item 1: a decision card is a trace", () => {
  test("session_decisions is listed as an indexed trace, so the guard and the sweep both see it", () => {
    expect(TEMPORARY_TRACES.session_decisions).toMatchObject({ reason: "decision", index: true, write: true });
  });

  for (const status of ["pending", "answered", "dismissed", "withdrawn", "checking"]) {
    test(`a ${status} card makes the session permanent at the sweep, and nothing is deleted`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      const id = await card(w, conv, status);
      const inbox = await w.t.run((ctx: any) => row(ctx, "decision_inbox", { decision_id: id, user_id: w.me, conversation_id: conv }));
      await sweep(w.t);
      expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "decision" });
      expect(await exists(w, id)).toBe(true);
      expect(await exists(w, inbox)).toBe(true);
    });
  }

  test("a card that appears in the grace day is not purged: the delete makes the session permanent instead", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    const id = await card(w, conv, "pending");
    const inbox = await w.t.run((ctx: any) => row(ctx, "decision_inbox", { decision_id: id, user_id: w.me, conversation_id: conv }));
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await exists(w, id)).toBe(true);
    expect(await exists(w, inbox)).toBe(true);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "decision" });
  });

  test("a card that exists when the session is marked refuses the mark", async () => {
    const w = await setup();
    const conv: any = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
    await card(w, conv, "answered");
    await expect(w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv })).rejects.toThrow(/Something already points at this session \(decision\)/);
  });

  test("asking through cast decide makes the session permanent as the card is written", async () => {
    const w = await setup();
    const token = "d".repeat(64);
    await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 }));
    const conv = await temporary(w, 60_000, { session_id: "sess-card" });
    const asked = await w.t.mutation(api.sessionDecisions.ask, { api_token: token, session_id: "sess-card", question: "Raise the price?", options: [{ label: "Raise" }, { label: "Keep" }] } as any);
    expect(asked.error).toBeUndefined();
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "decision" });
  });

  test("the observer's own suggestions are no trace: they have no inbox row, and the delete takes them with the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const id = await card(w, conv, "suggested");
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await exists(w, id)).toBe(false);
  });
});

describe("item 1: every insert site of a card calls makePermanent", () => {
  const root = __dirname;
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? (f === "_generated" || f === "node_modules" ? [] : files(p)) : /\.ts$/.test(f) && !/\.test\.ts$|\.testkit\.ts$/.test(f) ? [p] : [];
  });
  test("a file that inserts a session_decisions row also calls makePermanent, except the observer's suggestions", () => {
    const sites = files(root).filter((f) => /insert\(\s*"session_decisions"/.test(readFileSync(f, "utf8")));
    expect(sites.length).toBeGreaterThanOrEqual(5);
    const missing = sites.filter((f) => !/lib\/askObserver\.ts$/.test(f) && !/makePermanent\(/.test(readFileSync(f, "utf8"))).map((f) => f.slice(root.length + 1));
    expect(missing).toEqual([]);
  });
});
