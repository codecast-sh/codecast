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

test("an answer the web pressed after the withdrawal is kept as a late answer, never as the answer", async () => {
  const { t, ana, ask, page } = await setup();
  const a = await ask("sess-1", "Ship the draft as it is?");
  await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: a.id, session_id: "sess-1" });
  // The window still showed A as open: its answer rides the dispatch rail as a resolution patch.
  const patch = { session_decisions: { [a.id]: { status: "answered", answer_index: 1, resolved_at: Date.now() } } };
  await t.withIdentity({ subject: String(ana) }).mutation(api.dispatch.dispatch, { action: "answerDecision", args: [a.id, { index: 1 }], patches: patch });
  const { decision } = await page(a.id);
  expect(decision.status).toBe("withdrawn");
  expect(decision.answer_index).toBeUndefined();
  // A question bound to no run: the web had already sent "Decision: Revise" into the session.
  expect(decision.late_answer).toMatchObject({ label: "Revise", user_id: String(ana), sent_to_session: true });
});

test("a withdrawal with nothing after it names no replacement, and a question on another problem is not one", async () => {
  const { t, ask, page } = await setup();
  const a = await ask("sess-1", "Ship the draft as it is?");
  const [p1, p2] = await t.run(async (ctx) => {
    const user = (await ctx.db.query("users").first())!._id;
    const mk = (title: string) => ctx.db.insert("tasks", { user_id: user, title, status: "open", created_at: Date.now(), updated_at: Date.now() } as any);
    return [await mk("One"), await mk("Two")];
  });
  await t.run((ctx) => ctx.db.patch(a.id as any, { task_id: p1 } as any));
  await t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: a.id, session_id: "sess-1" });
  expect((await page(a.id)).replaced_by).toBeNull();
  const offProblem = await ask("sess-1", "A question about the other problem?");
  await t.run((ctx) => ctx.db.patch(offProblem.id as any, { task_id: p2 } as any));
  expect((await page(a.id)).replaced_by).toBeNull();
  const onProblem = await ask("sess-1", "Ship the draft with the new title?");
  await t.run((ctx) => ctx.db.patch(onProblem.id as any, { task_id: p1 } as any));
  expect((await page(a.id)).replaced_by).toMatchObject({ short_id: onProblem.short_id });
});
