// The world the plan review tests share: a team, a session with its folder and a few people, with helpers that ask for a
// round, write notes and answer a card the way the page does. A name with two dots keeps it out of the Convex deploy.
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

export const NOW = Date.now();
export const TOKEN = "plan-review-token";
export const FOLDER = "/code/app";
export const PATH = "docs/plans/rollout.md";
export const text = (n: string) => `# Rollout\n\n## Step one\nDo ${n}.\n\n## Step two\nCheck ${n}.\n`;

export async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
    for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "s1", short_id: "jx7plan", title: "planning",
      started_at: NOW, updated_at: NOW, message_count: 2, is_private: false, team_visibility: "full", status: "active", project_path: FOLDER, git_root: FOLDER,
    } as any);
    return { ada, bea, cy, acme, conv };
  });
  const asAda = t.withIdentity({ subject: `${ids.ada}|session` });
  const asBea = t.withIdentity({ subject: `${ids.bea}|session` });
  const asCy = t.withIdentity({ subject: `${ids.cy}|session` });
  const ask = (body: string, over: Record<string, unknown> = {}) => t.mutation(api.reviewNotes.planReviewAsk, { api_token: TOKEN, session_id: "s1", title: "Rollout", text: body, path: PATH, root: FOLDER, project_path: FOLDER, ...over } as any);
  const check = (body: string, over: Record<string, unknown> = {}) => t.query(api.reviewNotes.planReviewCheck, { api_token: TOKEN, session_id: "s1", path: PATH, text: body, root: FOLDER, ...over } as any);
  const rows = (table: string) => t.run(async (ctx) => (await ctx.db.query(table as any).collect()) as any[]);
  const note = (planId: any, round: number, client_id: string, body: string, quote = "Do one.") => ({ client_id, round, quote, body, block_index: 1, created_at: NOW, planId });
  const writeNotes = (as: typeof asAda, planId: any, drafts: any[]) => as.mutation(api.dispatch.dispatch, { action: "savePlanNotes", args: [String(planId), drafts] });
  // Approve names the text the screen drew, as the page does (plans.webGet's doc_round_hash): the card's own unless a test says otherwise; `null` sends none.
  const answer = async (as: typeof asAda, decision: any, action: "approve" | "changes", hash?: string | null, notes?: any[]) => {
    const card = await t.run(async (ctx) => ctx.db.get(decision));
    return as.mutation(api.reviewNotes.planReviewAnswer, { decision_id: String(decision), action, ...(hash === null ? {} : { hash: hash ?? (card as any)?.plan_review?.hash }), ...(notes ? { notes } : {}) });
  };
  // A round keeps no text: it points at a version row, which holds the text and its hash.
  const rounds = async () => { const versions = await rows("plan_versions"); return (await rows("plan_rounds")).map((r) => { const v = versions.find((x) => String(x._id) === String(r.version_id)); return { ...r, text: v?.content as string | undefined, hash: v?.hash as string | undefined }; }); };
  const sent = async () => (await rows("pending_messages")).map((m) => m.content as string);
  return { t, ids, asAda, asBea, asCy, ask, check, rows, rounds, note, writeNotes, answer, sent };
}
