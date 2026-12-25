// A form answered from the app reaches the server as the dispatch rail's patch (store answerDecision). Every field has to
// be answered, and an app from before the untouched-field fix sends a menu's first choice and a yes/no's No on its own,
// without saying the person chose them: those are kept, marked, and the asking session reads which to confirm.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { decisionAnswerLabel, formatDecisionAnswer } from "@codecast/shared/contracts";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { waitNoteOf } from "./lib/decisionFormAnswer";

setDefaultTimeout(60_000);

const NOW = Date.now();
const FORM = { fields: [
  { key: "region", label: "Region", type: "select", options: ["North", "South"] },
  { key: "size", label: "Size", type: "select", options: ["Small", "Large"] },
  { key: "tell", label: "Send a notice", type: "bool" },
] };

async function world(over: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const { ada, conv, id } = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "s1", short_id: "jx7form", title: "asker",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    } as any);
    const id = await ctx.db.insert("session_decisions", {
      conversation_id: conv, session_id: "s1", user_id: ada, asked_user_ids: [ada], short_id: "sd-1",
      question: "Where should it go?", options: [], kind: "form", form: FORM, blocking: true, created_at: NOW, status: "pending", ...over,
    } as any);
    return { ada, conv, id };
  });
  const as = t.withIdentity({ subject: `${ada}|session` });
  const row = (): Promise<any> => t.run((ctx) => ctx.db.get(id));
  const answer = (json: Record<string, unknown> | undefined, chosen?: boolean, extra: Record<string, unknown> = {}) =>
    as.mutation(api.dispatch.dispatch, {
      action: "answerDecision",
      args: [String(id), { json, ...(chosen ? { chosen } : {}) }],
      patches: { session_decisions: { [String(id)]: { status: "answered", answer_json: json, resolved_at: NOW + 5000, ...extra } } },
    });
  const say = async (json: Record<string, unknown>, client: string) => as.mutation(api.dispatch.dispatch, {
    action: "sendMessage",
    args: [String(conv), formatDecisionAnswer({ id: String(id), question: "Where should it go?", answer: decisionAnswerLabel({ kind: "form", options: [] }, { answer_json: json })! }), null, client],
  });
  const sent = async () => (await t.run((ctx) => ctx.db.query("pending_messages").collect())).map((m: any) => m.content as string);
  return { t, id, conv, row, answer, say, sent };
}

const UNTOUCHED = { region: "North", size: "Large", tell: false };

test("an app that says every field was chosen is taken at its word", async () => {
  const w = await world();
  await w.answer(UNTOUCHED, true);
  await w.say(UNTOUCHED, "c1");
  expect((await w.row()).status).toBe("answered");
  expect((await w.row()).answer_unconfirmed).toBeUndefined();
  expect(await w.sent()).toEqual([expect.not.stringContaining("Region")]);
});

test("an older app's answer is kept, marked, and the asking session reads which fields to confirm", async () => {
  const w = await world();
  await w.answer(UNTOUCHED);
  await w.say(UNTOUCHED, "c1");
  const row = await w.row();
  expect([row.status, row.answer_json]).toEqual(["answered", UNTOUCHED]);
  // Size was moved off its first choice, so the person touched it.
  expect(row.answer_unconfirmed).toEqual(["region", "tell"]);
  const sent = await w.sent();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Region (North)");
  expect(sent[0]).toContain("Send a notice (No)");
  expect(sent[0]).not.toContain("Size (");
  expect(waitNoteOf(row)).toContain("Region");
});

test("the note still reaches the session when the message arrives before the answer", async () => {
  const w = await world();
  await w.say(UNTOUCHED, "c1");
  await w.answer(UNTOUCHED);
  const sent = await w.sent();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("Region (North)");
});

test("answering again from an app that says each was chosen takes the mark off", async () => {
  const w = await world();
  await w.answer(UNTOUCHED);
  await w.answer(UNTOUCHED, true);
  expect((await w.row()).answer_unconfirmed).toBeUndefined();
});

test("an answer that leaves a field out is refused by name, and the card stays open", async () => {
  const w = await world();
  await expect(w.answer({ region: "South" }, true)).rejects.toThrow("Not answered: Size, Send a notice");
  await expect(w.answer(undefined, true, { answer_index: 0 })).rejects.toThrow("Not answered: Region, Size, Send a notice");
  await expect(w.answer({ region: "West", size: "Small", tell: true }, true)).rejects.toThrow("form field region must be one of: North, South");
  expect((await w.row()).status).toBe("pending");
});

test("the person's own words still answer a form", async () => {
  const w = await world();
  await w.answer(undefined, undefined, { answer_text: "Neither, wait a week" });
  expect((await w.row()).answer_text).toBe("Neither, wait a week");
});

test("a run acts on its card's answer with no session reading it, so there the older app is refused", async () => {
  const w = await world();
  await w.t.run(async (ctx) => {
    const user: any = (await ctx.db.get(w.id) as any).user_id;
    const run = await ctx.db.insert("workflow_runs", { user_id: user, workflow_id: await ctx.db.insert("workflows", { user_id: user, name: "w", slug: "w", source: "", nodes: [], edges: [], created_at: NOW, updated_at: NOW } as any), status: "paused", gate_decision_id: w.id, node_statuses: [], created_at: NOW, updated_at: NOW } as any);
    await ctx.db.patch(w.id, { workflow_run_id: run });
  });
  await expect(w.answer(UNTOUCHED)).rejects.toThrow("Region, Send a notice");
  expect((await w.row()).status).toBe("pending");
  await w.answer(UNTOUCHED, true);
  expect((await w.row()).status).toBe("answered");
});
