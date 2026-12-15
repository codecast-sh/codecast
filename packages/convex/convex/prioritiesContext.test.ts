// The in-session <priorities> text (ct-110186, design doc pl-1202): org.where
// sends it built on the server for the session's owner. A rollout owner gets
// Prompt 4 with their active priorities in rank order; everyone else today's
// compiled text, byte for byte; nobody's session lists another person's
// priorities, nor one the caller may not read. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { PRIORITIES_CONTEXT } from "@codecast/shared/contracts/priorities";
import { MAX_PRIORITY_LINES, PRIORITIES_SESSION_CONTEXT, priorityLines } from "./lib/prioritiesContext";
import type { Id } from "./_generated/dataModel";

setDefaultTimeout(60_000);

const ADA = "cc_test_prictx_ada";
const BEA = "cc_test_prictx_bea";
const NOW = Date.now();
const DAY = 86_400_000;

/**
 * Ada and Bea in team Acme (org and priorities on), Ada in the priority-sessions
 * rollout unless `adaFlag` is false, Bea only when `beaFlag`. Ada has pri-1
 * (placed 2nd), pri-2 (placed 1st), pri-6 (unplaced) active, and pri-3 set
 * aside, pri-4 done, pri-5 quiet. Bea has pri-9 (a session of hers listed to
 * the team on it, so Ada may read it) and pri-10 (nothing listed: hers alone).
 */
async function world(opts: { adaFlag?: boolean; beaFlag?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", ...(opts.adaFlag === false ? {} : { experiments: ["priority_sessions"] }) });
    const bea = await ctx.db.insert("users", { name: "Bea", ...(opts.beaFlag ? { experiments: ["priority_sessions"] } : {}) });
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, features: { priorities: true, org: true } });
    for (const [u, token] of [[ada, ADA], [bea, BEA]] as const) {
      await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 });
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: NOW, last_used_at: NOW });
    }
    const ws = `team:${acme}`;
    const priority = (user_id: Id<"users">, short_id: string, title: string, fields: Record<string, unknown>) => ctx.db.insert("priorities", {
      user_id, workspace: ws, short_id, title, summary: "", status: "active", refs: [], first_seen_at: NOW - 10 * DAY, last_active_at: NOW - DAY,
      written_at: NOW, created_at: NOW, updated_at: NOW, ...fields,
    });
    await priority(ada, "pri-1", "Grader in prod", { person_pos: 2 });
    await priority(ada, "pri-2", "Ship the beta", { person_pos: 1 });
    await priority(ada, "pri-6", "Docs site", { ai_rank: 3 });
    await priority(ada, "pri-3", "Old idea", { status: "set_aside", person_pos: 0.5 });
    await priority(ada, "pri-4", "Finished thing", { status: "done", done_at: NOW });
    await priority(ada, "pri-5", "Gone quiet", { status: "quiet" });
    const p9 = await priority(bea, "pri-9", "Hire a designer", { person_pos: 1 });
    await priority(bea, "pri-10", "Bea's secret", { person_pos: 2 });
    const conv = (user_id: Id<"users">, short_id: string, fields: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id, team_id: acme, agent_type: "claude_code", session_id: `uuid-${short_id}`, short_id, title: short_id,
      started_at: NOW, updated_at: NOW, message_count: 3, is_private: false, team_visibility: "full", status: "active", ...fields,
    });
    await conv(ada, "jx7ada1");
    await conv(bea, "jx7bea1", { priority_id: p9 });
    // A session run on Ada's machine (her token) that Bea owns.
    await conv(ada, "jx7own1", { owner_user_id: bea });
    return { ada, bea, acme };
  });
  const where = (token: string, session: string): Promise<any> => t.query((api as any).orgWhere.where, { api_token: token, session: `uuid-${session}` });
  return { t, ...ids, where };
}

const linesOf = (text: string) => text.split("\n").filter((l) => /^- pri-\d+: /.test(l));

describe("org.where's <priorities> text", () => {
  test("a rollout owner gets Prompt 4 with their active priorities in rank order; set aside, done and quiet ones are left out", async () => {
    const w = await world();
    const got = await w.where(ADA, "jx7ada1");
    expect(got.priorities).toBe(true);
    expect(got.priorities_context).toBe(PRIORITIES_SESSION_CONTEXT.replace("{priority_lines}", "- pri-2: Ship the beta\n- pri-1: Grader in prod\n- pri-6: Docs site"));
    expect(got.priorities_context.startsWith("<priorities>\nThis workspace keeps each person's priorities: the results they are driving at, ranked.")).toBe(true);
    expect(got.priorities_context).toContain('`cast priorities tell <id> "intent: <one line>"`');
    expect(got.priorities_context_for_other).toBeUndefined();
  });

  test("everyone else gets today's compiled text, byte for byte", async () => {
    const w = await world({ adaFlag: false });
    const got = await w.where(ADA, "jx7ada1");
    expect(got.priorities_context).toBe(PRIORITIES_CONTEXT);
    // A teammate's own session, outside the rollout, the same.
    expect((await w.where(BEA, "jx7bea1")).priorities_context).toBe(PRIORITIES_CONTEXT);
  });

  test("a teammate's session lists its own owner's priorities, never the caller's or anyone else's", async () => {
    const w = await world({ beaFlag: true });
    // Bea's own session: all of her active ones, none of Ada's.
    expect(linesOf((await w.where(BEA, "jx7bea1")).priorities_context)).toEqual(["- pri-9: Hire a designer", "- pri-10: Bea's secret"]);
    // A session Bea owns, run on Ada's machine: Bea's list as Ada may read it (pri-10 is Bea's alone), and none of Ada's.
    const theirs = await w.where(ADA, "jx7own1");
    expect(linesOf(theirs.priorities_context)).toEqual(["- pri-9: Hire a designer"]);
    expect(theirs.priorities_context).not.toContain("Ship the beta");
    expect(theirs.priorities_context_for_other).toBe(true);
    // Ada's own session lists hers alone.
    const mine = linesOf((await w.where(ADA, "jx7ada1")).priorities_context);
    expect(mine.some((l) => l.includes("pri-9") || l.includes("pri-10"))).toBe(false);
  });

  test("a session whose owner is outside the rollout gets today's text, though the caller is in it", async () => {
    const w = await world();
    expect((await w.where(ADA, "jx7own1")).priorities_context).toBe(PRIORITIES_CONTEXT);
  });

  test("the list stops at 30 lines and counts the rest", () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ short_id: `pri-${i + 1}`, title: `Result ${i + 1}` }));
    expect(MAX_PRIORITY_LINES).toBe(30);
    expect(priorityLines(rows(30)).split("\n")).toHaveLength(30);
    const cut = priorityLines(rows(1000)).split("\n");
    expect(cut).toHaveLength(31);
    expect(cut[29]).toBe("- pri-30: Result 30");
    expect(cut[30]).toBe("… and 970 more (`cast priorities ls`)");
  });
});
