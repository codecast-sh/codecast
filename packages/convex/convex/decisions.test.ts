import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { create, list } from "./decisions";

// `cast decisions add --session`: the session places the decision (its team,
// and so its workspace) only when the caller can read that session.

const TEAM_A = "teams_a";
const TEAM_B = "teams_b";
const ANA = "users_ana"; // team A
const BEN = "users_ben"; // team B
const TOKEN = "cast_decisions_token";

async function ctx() {
  const db = makeFakeDb({
    users: [{ _id: ANA, name: "Ana" }, { _id: BEN, name: "Ben" }],
    api_tokens: [{ _id: "tok_1", user_id: ANA, token_hash: await hashToken(TOKEN) }],
    team_memberships: [
      { _id: "m1", user_id: ANA, team_id: TEAM_A, role: "member", visibility: "full" },
      { _id: "m2", user_id: BEN, team_id: TEAM_B, role: "member", visibility: "full" },
    ],
    teams: [{ _id: TEAM_A, name: "A" }, { _id: TEAM_B, name: "B" }],
    conversations: [
      { _id: "conv_ben", session_id: "sess-ben", user_id: BEN, team_id: TEAM_B, is_private: false, status: "active" },
      { _id: "conv_ana", session_id: "sess-ana", user_id: ANA, team_id: TEAM_A, is_private: false, status: "active" },
    ],
    managed_sessions: [],
    decisions: [],
  });
  return { db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => null } } as any;
}

describe("decisions.create", () => {
  test("another team's session does not place the decision in that team", async () => {
    const c = await ctx();
    const r = await (create as any)._handler(c, { api_token: TOKEN, title: "Use Postgres", rationale: "fits", session_id: "sess-ben" });
    expect(r.success).toBe(true);
    const row = c.db._tables.decisions[0];
    expect(row.user_id).toBe(ANA);
    expect(row.workspace).not.toBe(`team:${TEAM_B}`);
    expect(row.team_id).not.toBe(TEAM_B);
    expect(row.conversation_id).toBeUndefined();
  });

  test("the caller's own team visible session still places it", async () => {
    const c = await ctx();
    const r = await (create as any)._handler(c, { api_token: TOKEN, title: "Use Postgres", rationale: "fits", session_id: "sess-ana" });
    expect(r.success).toBe(true);
    const row = c.db._tables.decisions[0];
    expect(row.workspace).toBe(`team:${TEAM_A}`);
    expect(row.conversation_id).toBe("conv_ana");
  });
});

describe("decisions.list by id", () => {
  const row = (id: string, workspace: string, created_at: number) => ({ _id: id, user_id: ANA, workspace, title: `title ${id}`, rationale: "why", created_at });
  const byId = (c: any, id: string) => (list as any)._handler(c, { api_token: TOKEN, id });

  test("finds one decision by the prefix the list prints, however many are newer, and none the caller cannot read", async () => {
    const c = await ctx();
    c.db._tables.decisions.push(row("qd7oldd000", `team:${TEAM_A}`, 1), row("qd7bensss0", `team:${TEAM_B}`, 2));
    // More than any page of the newest rows this module reads (2,000 per workspace).
    for (let i = 0; i < 2100; i++) c.db._tables.decisions.push(row(`qd9${i}`, `team:${TEAM_A}`, 10 + i));
    expect((await byId(c, "qd7oldd")).decisions.map((d: any) => d.id)).toEqual(["qd7oldd000"]);
    expect(await byId(c, "qd7bens")).toEqual({ error: "No decision qd7bens you can read" });
  });

  test("a prefix two decisions share names both, counting only the readable ones", async () => {
    const c = await ctx();
    c.db._tables.decisions.push(
      row("qd7e2mn111", `team:${TEAM_A}`, 1), row("qd7e2mn222", `team:${TEAM_A}`, 2), row("qd7e2mn333", `team:${TEAM_B}`, 3),
      row("qd7solo111", `team:${TEAM_A}`, 4), row("qd7solo222", `team:${TEAM_B}`, 5),
    );
    expect(await byId(c, "qd7e2mn")).toEqual({ error: "qd7e2mn matches 2 decisions; pass more of the id: qd7e2mn111 (title qd7e2mn111), qd7e2mn222 (title qd7e2mn222)" });
    expect((await byId(c, "qd7e2mn1")).decisions.map((d: any) => d.id)).toEqual(["qd7e2mn111"]);
    expect((await byId(c, "qd7solo")).decisions.map((d: any) => d.id)).toEqual(["qd7solo111"]);
    expect((await byId(c, "qd7")).error).toStartWith("Not a decision id: qd7");
    const reversed = await (create as any)._handler(c, { api_token: TOKEN, title: "New", rationale: "why", supersedes: "qd7e2mn" });
    expect(reversed.error).toStartWith("qd7e2mn matches 2 decisions");
  });
});
