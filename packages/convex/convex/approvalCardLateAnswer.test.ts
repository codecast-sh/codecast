// A web answer that reaches an approval card already answered elsewhere (a stale copy in another tab or device) is a
// late answer, not a refusal: the dispatch rail drops it the way it drops a late answer to any other decision, and
// the first answer stays on record. It used to throw "This approval card is already answered: it is answered once."
// from applyPatches, so the person saw a failure toast and an error report (eg-6391, ct-112359).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

setDefaultTimeout(60_000);

test("a late web answer to an answered approval card is dropped, not thrown", async () => {
  const NOW = Date.now();
  const t = convexTest(schema, allModules);
  const { ada, card } = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "s1", short_id: "jx7appr", title: "landing",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    } as any);
    const card = await ctx.db.insert("session_decisions", {
      conversation_id: conv, session_id: "s1", user_id: ada, asked_user_ids: [ada], short_id: "sd-1",
      question: "Merge this change?", options: [{ label: "Approve merge" }, { label: "Revise" }, { label: "Drop" }],
      blocking: true, created_at: NOW, approval_card: true,
      approval: { repository: "acme/app", judged_key: "k1", files: ["a.ts"], asked: [ada] },
      // Already answered from another device: Approve merge.
      status: "answered", answer_index: 0, resolved_at: NOW - 1000, resolved_by: ada,
    } as any);
    return { ada, card };
  });
  const as = t.withIdentity({ subject: `${ada}|session` });
  // The stale tab still shows the card open and answers it: Revise.
  await as.mutation(api.dispatch.dispatch, {
    action: "answerDecision",
    args: [String(card), { answer_index: 1 }],
    patches: { session_decisions: { [String(card)]: { status: "answered", answer_index: 1, resolved_at: NOW } } },
  });
  const row: any = await t.run((ctx) => ctx.db.get(card));
  expect([row.status, row.answer_index, row.resolved_at]).toEqual(["answered", 0, NOW - 1000]);
});
