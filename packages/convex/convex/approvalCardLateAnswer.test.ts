// A web answer that reaches an approval card already answered elsewhere (a stale copy in another tab or device) is a
// late answer, not a refusal: the dispatch rail drops it the way it drops a late answer to any other decision, and
// the first answer stays on record. It used to throw "This approval card is already answered: it is answered once."
// from applyPatches, so the person saw a failure toast and an error report (eg-6391, ct-112359). An answer to a card
// still pending is refused as before, and an ordinary decision's answer can still be changed.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

setDefaultTimeout(60_000);

const NOW = Date.now();
const OPTIONS = [{ label: "Approve merge" }, { label: "Revise" }, { label: "Drop" }];

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada", github_username: "ada" } as any);
    const bob = await ctx.db.insert("users", { name: "Bob", github_username: "bob" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "s1", short_id: "jx7appr", title: "landing",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    } as any);
    // Bob opened pull request #7; nothing runs behind it.
    await ctx.db.insert("pull_requests", { repository: "acme/app", number: 7, author_github_username: "bob", title: "Fix", state: "open", created_at: NOW, updated_at: NOW } as any);
    return { ada, bob, conv };
  });
  // An approval card codecast posted about that pull request, asking `asked`.
  const card = (short_id: string, asked: any[], over: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("session_decisions", {
    conversation_id: ids.conv, session_id: "s1", user_id: ids.ada, asked_user_ids: asked, short_id,
    question: "Merge this change?", options: OPTIONS, blocking: true, created_at: NOW, status: "pending", approval_card: true,
    approval: { repository: "acme/app", pr_number: 7, judged_key: `k-${short_id}`, files: ["a.ts"], asked },
    ...over,
  } as any));
  return { t, card, ...ids };
}

const answer = (id: unknown, fields: Record<string, unknown>) => ({
  action: "answerDecision",
  args: [String(id), fields.answer_index === undefined ? { dismiss: true } : { index: fields.answer_index }],
  patches: { session_decisions: { [String(id)]: { resolved_at: NOW + 5000, ...fields } } },
});

test("a late web answer to an answered approval card is dropped, not thrown, and the first answer stays on record", async () => {
  const { t, ada, card } = await world();
  const id = await card("sd-1", [ada]);
  const as = t.withIdentity({ subject: `${ada}|session` });
  const approvals = () => t.run((ctx) => ctx.db.query("change_approvals").collect());

  // Ada approves the merge on one device: the card closes and records one approval.
  await as.mutation(api.dispatch.dispatch, answer(id, { status: "answered", answer_index: 0 }));
  const first: any = await t.run((ctx) => ctx.db.get(id));
  expect([first.status, first.answer_index, String(first.resolved_by)]).toEqual(["answered", 0, String(ada)]);
  const recorded = await approvals();
  expect(recorded).toHaveLength(1);

  // Her other tab still shows it open and answers Revise, then dismisses it: neither throws, neither writes.
  await as.mutation(api.dispatch.dispatch, answer(id, { status: "answered", answer_index: 1 }));
  await as.mutation(api.dispatch.dispatch, answer(id, { status: "dismissed" }));
  expect(await t.run((ctx) => ctx.db.get(id))).toEqual(first);
  expect(await approvals()).toEqual(recorded);
});

test("an answer to a pending approval card that would not count is still refused on the dispatch rail", async () => {
  const { t, ada, bob, card } = await world();
  // The card asks Ada; Bob can read and resolve the row, but it does not ask him.
  const notAsked = await card("sd-2", [ada], { asked_user_ids: [ada, bob] });
  // A card that asks Bob, who opened the pull request: his approval does not count.
  const author = await card("sd-3", [bob]);
  const bobAs = t.withIdentity({ subject: `${bob}|session` });

  await expect(bobAs.mutation(api.dispatch.dispatch, answer(notAsked, { status: "answered", answer_index: 0 }))).rejects.toThrow("Only Ada answers this approval card: it asks them, not you.");
  await expect(bobAs.mutation(api.dispatch.dispatch, answer(author, { status: "answered", answer_index: 0 }))).rejects.toThrow("You opened this pull request, so your approval of it does not count");
  for (const id of [notAsked, author]) expect(((await t.run((ctx) => ctx.db.get(id))) as any).status).toBe("pending");
  expect(await t.run((ctx) => ctx.db.query("change_approvals").collect())).toEqual([]);
});

test("an ordinary answered decision can still be changed from the web", async () => {
  const { t, ada, bob, conv } = await world();
  const id = await t.run((ctx) => ctx.db.insert("session_decisions", {
    conversation_id: conv, session_id: "s1", user_id: ada, asked_user_ids: [ada, bob], short_id: "sd-4",
    question: "Which store?", options: [{ label: "Postgres" }, { label: "SQLite" }], blocking: true, created_at: NOW,
    status: "answered", answer_index: 0, resolved_at: NOW - 1000, resolved_by: ada, answered_by: { kind: "user", id: String(ada) },
  } as any));
  await t.withIdentity({ subject: `${bob}|session` }).mutation(api.dispatch.dispatch, answer(id, { status: "answered", answer_index: 1 }));
  const row: any = await t.run((ctx) => ctx.db.get(id));
  expect([row.status, row.answer_index, row.answered_by]).toEqual(["answered", 1, { kind: "user", id: String(bob) }]);
});
