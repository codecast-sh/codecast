// ct-106603: a session takes a question back and asks a new one in its place. The withdrawn
// question's page (getWithDoc, which the web page and the queue both read) must lead the person
// to the replacement, and an answer the person pressed after the withdrawal must be on record so
// the page can say what happened to it, on reload and on another device. Synthetic data only.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "w".repeat(64);
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

const OPTIONS = [{ label: "Approve", description: "go ahead" }, { label: "Revise", description: "change it" }];

async function setup() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ana = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    for (const [session_id, short_id] of [["sess-1", "jx7wdr1"], ["sess-2", "jx7wdr2"]]) {
      await ctx.db.insert("conversations", {
        user_id: ana, agent_type: "claude_code", session_id, short_id, title: "Work",
        started_at: now, updated_at: now, message_count: 3, is_private: true, status: "active", project_path: "/repo",
      } as any);
    }
    return ana;
  });
  const ask = async (session_id: string, question: string) => {
    const r = await t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id, question, options: OPTIONS });
    expect(r.error).toBeUndefined();
    return r as { id: string; short_id: string };
  };
  const page = (id: string) => t.withIdentity({ subject: String(ana) }).query(api.sessionDecisions.getWithDoc, { decision_id: id });
  return { t, ana, ask, page };
}

test("a withdrawn question's page names the question its session asked in its place, and no other", async () => {
  const { t, ask, page } = await setup();
  const earlier = await ask("sess-1", "An earlier question from the same session?");
  const a = await ask("sess-1", "Ship the draft as it is?");
  const w = await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: a.id, session_id: "sess-1" });
  expect(w.status).toBe("withdrawn");
  const other = await ask("sess-2", "A question from a different session?");
  const b = await ask("sess-1", "Ship the draft with the new title?");

  const detail = await page(a.id);
  expect(detail.decision.status).toBe("withdrawn");
  const text = JSON.stringify(detail);
  // The replacement is reachable from A's page.
  expect(text).toContain(b.short_id);
  // Never a question from another session, nor one asked before A was withdrawn.
  expect(text).not.toContain(other.short_id);
  expect(text).not.toContain(earlier.short_id);
});

test("an answer pressed after the withdrawal is on record on the withdrawn question's page", async () => {
  const { t, ask, page } = await setup();
  const a = await ask("sess-1", "Ship the draft as it is?");
  await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: a.id, session_id: "sess-1" });
  await ask("sess-1", "Ship the draft with the new title?");

  const before = await page(a.id);
  // The person presses Approve on the page they still had open.
  await t.withIdentity({ subject: String(before.decision.user_id) }).mutation(api.sessionDecisions.resolve, { decision_id: a.id, status: "answered", answer_index: 0 });
  const after = await page(a.id);
  // The page payload must change: something now records that Approve arrived late,
  // so the page can say so instead of "Withdrawn before anyone answered it".
  expect(after).not.toEqual(before);
});
