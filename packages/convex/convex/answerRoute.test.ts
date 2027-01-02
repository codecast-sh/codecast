// The recorded route of an answer (lib/answerRoute.ts).
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { parseDecisionAnswer } from "@codecast/shared/contracts";
import { AGENT_TAB_REFUSED, agentTabOf, answeredByStamp, carriedByAgent, HOSTED_ANSWER_IN_PERSON } from "./lib/answerRoute";
import { answersShip } from "./lib/decisionAccess";
import { matchGateChoice, OWN_WORDS_LEAD, ownWordsOf } from "@codecast/shared/contracts/gateReply";
import { gateAnswerOf, gateKeptOn, gateMirror } from "./lib/gateChoices";
import { answerLabel, normalizeVerdict } from "./lib/decisionVerdict";
import { clientAnswerRefusal } from "./dispatch";
import { answerCore, answerRefusal, finalizeAnswer } from "./sessionDecisions";

setDefaultTimeout(60_000);

const NOW = Date.now();
const backends: any[] = [];
afterEach(async () => {
  setSystemTime();
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function world() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, agent_type: "claude_code", session_id: "s1", short_id: "jx7rout", title: "Garden plan",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active", project_path: "/repo", owner_device_id: "dev-ada",
    } as any);
    return { ada, conv };
  });
  const card = (over: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("session_decisions", {
    conversation_id: ids.conv, session_id: "s1", user_id: ids.ada, asked_user_ids: [ids.ada], short_id: "sd-1",
    question: "Which flowers?", options: [{ label: "Tulips" }, { label: "Roses" }], blocking: true, created_at: NOW, status: "pending", ...over,
  } as any));
  const send = (id: unknown, fields: Record<string, unknown>, chosen = false) => t.withIdentity({ subject: `${ids.ada}|session` }).mutation(api.dispatch.dispatch, {
    action: "answerDecision",
    args: [String(id), fields.status === "dismissed" ? { dismiss: true } : { index: fields.answer_index, json: fields.answer_json, ...(chosen ? { chosen } : {}) }],
    patches: { session_decisions: { [String(id)]: { resolved_at: NOW + 5000, ...fields } } },
  });
  const row = (id: any): Promise<any> => t.run((ctx) => ctx.db.get(id));
  const messages = () => t.run((ctx) => ctx.db.query("pending_messages").collect());
  return { t, ...ids, card, send, row, messages, mark: { kind: "user", id: String(ids.ada), agent_tab: true } };
}

test("the route helpers", () => {
  expect([carriedByAgent({}), carriedByAgent({ agent_tab: false }), carriedByAgent({ agent_tab: true }), carriedByAgent({ via: "c1" }), carriedByAgent(null)]).toEqual([false, false, true, true, false]);
  expect(answeredByStamp({ kind: "user", id: "u1", signed_in: true })).toEqual({ kind: "user", id: "u1" });
  expect(answeredByStamp({ kind: "user", id: "u1" })).toEqual({ kind: "user", id: "u1", by_token: true });
  expect(agentTabOf({ answered_by: { agent_tab: "yes" } })).toBe(false);
});

test("an answer with a route keeps it and is delivered once", async () => {
  const { card, send, row, messages, mark } = await world();
  const id = await card();
  await send(id, { status: "answered", answer_index: 1, answered_by: mark });
  expect(await row(id)).toMatchObject({ status: "answered", answer_index: 1, answered_by: mark });
  const sent = await messages();
  expect(sent.map((m: any) => parseDecisionAnswer(m.content)?.answer)).toEqual(["Roses"]);
});

test("an answer without a route is as before", async () => {
  const { ada, card, send, row, messages } = await world();
  const id = await card();
  await send(id, { status: "answered", answer_index: 0 });
  expect((await row(id)).answered_by).toEqual({ kind: "user", id: String(ada) });
  expect(await messages()).toHaveLength(0);
});

test("only the route is read from what the app sends in answered_by", async () => {
  const { ada, conv, card, send, row } = await world();
  const id = await card();
  await send(id, { status: "answered", answer_index: 0, answered_by: { kind: "role", id: "someone-else", via: String(conv), agent_tab: true } });
  expect((await row(id)).answered_by).toEqual({ kind: "user", id: String(ada), agent_tab: true });
});

test("a changed answer takes its own route, and says what it replaces", async () => {
  const { ada, card, send, row, messages, mark } = await world();
  const id = await card();
  await send(id, { status: "answered", answer_index: 0, answered_by: mark });
  await send(id, { status: "answered", answer_index: 1, answered_by: mark });
  const parsed = (await messages()).map((m: any) => parseDecisionAnswer(m.content));
  expect(parsed.map((p) => p?.answer)).toEqual(["Tulips", "Roses"]);
  expect(parsed[1]?.detail).toContain("which was: Tulips");
  await send(id, { status: "answered", answer_index: 0 });
  expect((await row(id)).answered_by).toEqual({ kind: "user", id: String(ada) });
  expect(await messages()).toHaveLength(2);
});

test("the same answer arriving again delivers nothing more, and each change is delivered, all in one millisecond", async () => {
  setSystemTime(new Date(NOW));
  const { card, send, messages, mark } = await world();
  const id = await card();
  const answers = async () => (await messages()).map((m: any) => parseDecisionAnswer(m.content)?.answer);
  const first = { status: "answered", answer_index: 0, answered_by: mark };
  await send(id, first);
  await send(id, first);
  expect(await answers()).toEqual(["Tulips"]);
  const change = { ...first, answer_index: 1 };
  await send(id, change);
  await send(id, change);
  expect(await answers()).toEqual(["Tulips", "Roses"]);
  await send(id, first);
  expect(await answers()).toEqual(["Tulips", "Roses", "Tulips"]);
});

test("confirming an answer marked unconfirmed is delivered once", async () => {
  const { t, card, send, row, messages, mark } = await world();
  const id = await card({
    kind: "form", options: [], form: { fields: [{ key: "bed", label: "Bed", type: "select", options: ["North", "South"] }] },
    status: "answered", answer_json: { bed: "North" }, answer_unconfirmed: ["bed"], answered_by: mark,
  });
  // Still marked: an answer that may be untouched confirms nothing.
  await send(id, { status: "answered", answer_json: { bed: "North" }, answered_by: mark });
  expect((await row(id)).answer_unconfirmed).toEqual(["bed"]);
  const before = (await messages()).length;
  const confirm = { status: "answered", answer_json: { bed: "North" }, answered_by: mark };
  await send(id, confirm, true);
  await send(id, confirm, true);
  expect((await row(id)).answer_unconfirmed).toBeUndefined();
  const sent = (await messages()).slice(before).map((m: any) => parseDecisionAnswer(m.content)?.detail);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("confirms my earlier answer");
});

test("a card asked again delivers its new answer, once", async () => {
  const { t, ada, card, send, row, messages, mark } = await world();
  const id = await card();
  await t.run(async (ctx) => {
    const grant = await ctx.db.insert("decision_grants", { workspace: `user:${ada}`, role: "lead", granted_by: ada, created_at: NOW } as any);
    await finalizeAnswer(ctx as any, (await ctx.db.get(id)) as any, { status: "answered", answer_index: 0 } as any, { kind: "role", id: "lead", grant_id: grant } as any, { deliver: true, now: NOW });
  });
  await t.withIdentity({ subject: `${ada}|session` }).mutation(api.dispatch.dispatch, { action: "reopenDecision", args: [String(id)] });
  expect((await row(id)).status).toBe("pending");
  const again = { status: "answered", answer_index: 1, answered_by: mark };
  await send(id, again);
  await send(id, again);
  expect((await messages()).map((m: any) => parseDecisionAnswer(m.content)?.answer)).toEqual(["Tulips", "Roses"]);
});

test("an answer the server sends says once which fields to confirm", async () => {
  const { card, send, row, messages, mark } = await world();
  const id = await card({ kind: "form", options: [], form: { fields: [{ key: "bed", label: "Bed", type: "select", options: ["North", "South"] }] } });
  const notes = async () => (await messages()).map((m: any) => m.content.split("Confirm before you act on this: ").slice(1).map((s: string) => s.split(".")[0]));
  const north = { status: "answered", answer_json: { bed: "North" }, answered_by: mark };
  await send(id, north);
  await send(id, north);
  expect((await row(id)).answer_unconfirmed).toEqual(["bed"]);
  expect(await notes()).toEqual([["Bed (North)"]]);
  // A change the person chose has nothing to confirm; one that may be untouched names its own value.
  await send(id, { ...north, answer_json: { bed: "South" } }, true);
  expect(await notes()).toEqual([["Bed (North)"], []]);
  await send(id, north);
  await send(id, north);
  expect(await notes()).toEqual([["Bed (North)"], [], ["Bed (North)"]]);
  // Chosen, then the same answer again without the choice: no new answer, so the note comes alone.
  await send(id, north, true);
  await send(id, north);
  await send(id, north);
  expect((await notes()).slice(3)).toEqual([[], ["Bed (North)"]]);
});

test("a dismissal keeps its route and delivers nothing; a silent card delivers nothing either", async () => {
  const { card, send, row, messages, mark } = await world();
  const gone = await card();
  await send(gone, { status: "dismissed", answered_by: mark });
  expect((await row(gone)).answered_by).toEqual(mark);
  await send(await card({ short_id: "sd-2", silent: true }), { status: "answered", answer_index: 0, answered_by: mark });
  expect(await messages()).toHaveLength(0);
});

test("cards that take only their person's own answer apply the recorded route", async () => {
  const { t, ada, conv, card, send, row, messages, mark } = await world();
  const workflow = await t.run((ctx) => ctx.db.insert("workflows", { user_id: ada, name: "change", nodes: [{ id: "drive", type: "agent", label: "Drive" }, { id: "presenter", type: "agent", label: "Present", subagent_of: "drive" }], edges: [], created_at: NOW, updated_at: NOW } as any));
  const run = await t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: ada, workflow_id: workflow, status: "running", node_statuses: [], created_at: NOW, updated_at: NOW } as any));
  const cards = {
    approval: await card({ short_id: "sd-3", options: [{ label: "Approve merge" }, { label: "Revise" }], approval_card: true, approval: { repository: "acme/app", pr_number: 7, judged_key: "k", files: ["a.ts"], asked: [ada] } }),
    command: await card({ short_id: "sd-4", options: [{ label: "Approve" }, { label: "Deny" }], run: { argv: ["task", "ls"], state: "waiting", device_id: "dev-ada" } }),
    ship: await card({ short_id: "sd-5", options: [{ label: "Ship", route: "ship" }, { label: "Revise", route: "revise" }], workflow_run_id: run }),
  };
  const { RUN_OPTIONS } = await import("@codecast/shared/contracts/commandRun");
  await t.run((ctx) => ctx.db.patch(cards.command, { options: [...RUN_OPTIONS] }));
  const move = await card({ short_id: "sd-6", options: [{ label: "Move it" }, { label: "Leave it" }] });
  await t.run((ctx) => ctx.db.patch(conv, { folder_move: { card_id: move, kind: "widen", from_dir: "/repo", to_dir: "/other", at: NOW } } as any));
  for (const [name, id] of Object.entries({ ...cards, move })) {
    const refused = await send(id, { status: "answered", answer_index: 0, answered_by: mark }).then(() => "", (e: any) => String(e.message));
    expect(`${name}: ${refused}`).toContain(AGENT_TAB_REFUSED);
    expect((await row(id)).status).toBe("pending");
  }
  expect(await messages()).toHaveLength(0);
  // Declining stands.
  await send(cards.command, { status: "answered", answer_index: 1, answered_by: mark });
  expect(await row(cards.command)).toMatchObject({ status: "answered", run: { state: "skipped" }, answered_by: mark });
  await send(cards.approval, { status: "answered", answer_index: 0 });
  expect(await row(cards.approval)).toMatchObject({ status: "answered", answered_by: { kind: "user", id: String(ada) } });
});

test("priority, Vault and hosted cards apply the recorded route", async () => {
  const { t, ada, conv, card, send, row, mark } = await world();
  const bea = await t.run((ctx) => ctx.db.insert("users", { name: "Bea" } as any));
  const secret = await t.run((ctx) => ctx.db.insert("secrets", { user_id: ada, workspace: `user:${ada}`, name: "sample-key", kind: "key", short_id: "sec-1", created_at: NOW, updated_at: NOW } as any));
  const hosted = await t.run((ctx) => ctx.db.insert("conversations", { user_id: ada, agent_type: "codecast", session_id: "s2", title: "Errands", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active" } as any));
  const { APPROVE_FOR_SESSION, DENY } = await import("@codecast/shared/contracts/secrets");
  const { GIVE_FOR_SESSION } = await import("@codecast/shared/contracts/secretAccess");
  const cards = {
    priority: await card({ short_id: "sd-7", priority_card: { changes: [] } }),
    read: await card({ short_id: "sd-8", options: [{ label: APPROVE_FOR_SESSION }, { label: DENY }], category: "access" }),
    hosted: await card({ short_id: "sd-10", conversation_id: hosted }),
    ask: await card({ short_id: "sd-9", options: [{ label: GIVE_FOR_SESSION }, { label: "Decline" }], category: "access" }),
  };
  await t.run(async (ctx) => {
    await ctx.db.insert("secret_approvals", { secret_id: secret, conversation_id: conv, user_id: ada, workspace: `user:${ada}`, decision_id: cards.read, status: "pending", created_at: NOW } as any);
    await ctx.db.insert("secret_access_asks", { secret_id: secret, workspace: `user:${ada}`, user_id: bea, why: "The page", at: NOW, conversation_id: conv, decision_id: cards.ask } as any);
  });
  for (const [name, id] of Object.entries(cards)) {
    const refused = await send(id, { status: "answered", answer_index: 0, answered_by: mark }).then(() => "", (e: any) => String(e.message));
    expect(`${name}: ${refused}`).toContain(AGENT_TAB_REFUSED);
    expect((await row(id)).status).toBe("pending");
  }
});

test("an answer the server gives itself keeps its route", async () => {
  const { t, ada, card, row, mark } = await world();
  const auth = { userId: ada as any, signed_in: true };
  const plain = await card();
  const out = await t.run((ctx) => answerCore(ctx as any, auth, { decision_id: String(plain), answer_index: 0, agent_tab: true }));
  expect(out.answered_by).toEqual(mark);
  expect((await row(plain)).answered_by).toEqual(mark);
  const approval = await card({ short_id: "sd-2", options: [{ label: "Approve merge" }, { label: "Revise" }], approval_card: true, approval: { repository: "acme/app", judged_key: "k", files: [], asked: [ada] } });
  const refused = await t.run((ctx) => answerCore(ctx as any, auth, { decision_id: String(approval), answer_index: 0, agent_tab: true }));
  expect(refused.error).toBe(AGENT_TAB_REFUSED);
  expect((await row(approval)).status).toBe("pending");
});

test("a run's gate answered in words applies the route its card would", async () => {
  const { t, ada, card, row, mark } = await world();
  const nodes = (own: boolean) => [{ id: "drive", type: "agent", label: "Drive" }, ...(own ? [{ id: "presenter", type: "agent", label: "Present", subagent_of: "drive" }] : [])];
  const gate = async (own: boolean, short_id: string) => {
    const workflow = await t.run((ctx) => ctx.db.insert("workflows", { user_id: ada, name: "change", nodes: nodes(own), edges: [], created_at: NOW, updated_at: NOW } as any));
    const run = await t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: ada, workflow_id: workflow, status: "paused", gate_choices: [{ key: "S", label: "[S] Ship", target: "exit" }, { key: "R", label: "[R] Revise", target: "drive" }], node_statuses: [], created_at: NOW, updated_at: NOW } as any));
    const id = await card({ short_id, options: [{ label: "Ship" }, { label: "Revise" }], workflow_run_id: run });
    await t.run((ctx) => ctx.db.patch(run, { gate_decision_id: id } as any));
    return { run, id };
  };
  const press = (run: unknown, response: string, result?: { agent: true }) =>
    t.withIdentity({ subject: `${ada}|session` }).mutation(api.dispatch.dispatch, { action: "respondToGate", args: [String(run), response], ...(result ? { result } : {}) });

  const landing = await gate(true, "sd-11");
  await expect(press(landing.run, "S", { agent: true })).rejects.toThrow(AGENT_TAB_REFUSED);
  expect((await row(landing.id)).status).toBe("pending");
  await press(landing.run, "S");
  expect(await row(landing.id)).toMatchObject({ status: "answered", answer_index: 0, answered_by: { kind: "user", id: String(ada) } });

  const plain = await gate(false, "sd-12");
  await press(plain.run, "R", { agent: true });
  expect((await row(plain.id)).answered_by).toEqual(mark);
});

test("a trial card's answer keeps its route on the decision behind it, and a trial's Ship is taken", async () => {
  const { t, ada, card, row, mark } = await world();
  const { project, run } = await t.run(async (ctx) => {
    const project = await ctx.db.insert("projects", { title: "Trial", user_id: ada, workspace: `user:${ada}`, status: "active", line_trial: { since: NOW, by: ada }, created_at: NOW, updated_at: NOW } as any);
    const workflow = await ctx.db.insert("workflows", { user_id: ada, name: "change", nodes: [{ id: "drive", type: "agent", label: "Drive" }, { id: "presenter", type: "agent", label: "Present", subagent_of: "drive" }, { id: "decide", type: "human", label: "Decide" }], edges: [], created_at: NOW, updated_at: NOW } as any);
    const run = await ctx.db.insert("workflow_runs", { user_id: ada, workflow_id: workflow, status: "paused", gate_node_id: "decide", gate_choices: [{ key: "S", label: "[S] Ship", target: "exit" }], node_statuses: [], created_at: NOW, updated_at: NOW } as any);
    return { project, run };
  });
  const id = await card({ options: [{ label: "Ship" }], workflow_run_id: run, trial: true });
  const trialCard = await t.run(async (ctx) => {
    await ctx.db.patch(run, { gate_decision_id: id } as any);
    return await ctx.db.insert("trial_cards", { short_id: "tc-1", project_id: project, run_id: run, node_id: "decide", kind: "gate", decision_id: id, status: "waiting", created_at: NOW, updated_at: NOW } as any);
  });
  await t.withIdentity({ subject: `${ada}|session` }).mutation(api.dispatch.dispatch, { action: "trialAnswer", args: [String(trialCard), "S"], result: { agent: true } });
  expect(await row(id)).toMatchObject({ status: "answered", answer_index: 0, answered_by: mark });
});

test("a hosted card answered with --for-human says where its owner answers it", async () => {
  const { t, ada, card, send, row } = await world();
  const hosted = await t.run((ctx) => ctx.db.insert("conversations", { user_id: ada, agent_type: "codecast", session_id: "s2", title: "Errands", started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active" } as any));
  const id = await card({ conversation_id: hosted, session_id: "s2" });
  const out = await t.run((ctx) => answerCore(ctx as any, { userId: ada as any }, { decision_id: String(id), session_id: "s1", for_human: true, answer_index: 0 }));
  expect(out.error).toBe(HOSTED_ANSWER_IN_PERSON);
  expect((await row(id)).status).toBe("pending");
  await send(id, { status: "answered", answer_index: 0 });
  expect((await row(id)).answered_by).toEqual({ kind: "user", id: String(ada) });
});

async function landingCard(kind = "single", keyless = false) {
  const w = await world();
  const { t, ada, card } = w;
  const { task, run } = await t.run(async (ctx) => {
    const task = await ctx.db.insert("tasks", { user_id: ada, workspace: `user:${ada}`, title: "Garden", short_id: "ct-1", status: "open", created_at: NOW, updated_at: NOW } as any);
    const workflow = await ctx.db.insert("workflows", { user_id: ada, name: "change", nodes: [{ id: "drive", type: "agent" }, { id: "presenter", type: "agent", subagent_of: "drive" }], edges: [], created_at: NOW, updated_at: NOW } as any);
    const run = await ctx.db.insert("workflow_runs", { user_id: ada, task_id: task, workflow_id: workflow, status: "paused", gate_choices: [{ key: "S", label: "[S] Ship", target: "exit" }, { key: "R", label: "[R] Revise", target: "drive" }], node_statuses: [], created_at: NOW, updated_at: NOW } as any);
    return { task, run };
  });
  const id = await card({ kind, task_id: task, workflow_run_id: run, card: { recommend: { verdict: "ship" } }, options: [{ label: "Ship", route: "ship" }, { label: "Revise", route: "revise" }, keyless ? { label: "Ask later" } : { label: "Drop", route: "drop" }] });
  await t.run((ctx) => ctx.db.patch(run, { gate_decision_id: id } as any));
  const app = t.withIdentity({ subject: `${ada}|session` });
  const pending = async () => {
    expect((await w.row(id)).status).toBe("pending");
    expect(await t.run((ctx) => ctx.db.query("change_approvals").collect())).toHaveLength(0);
  };
  return { ...w, task, run, id, app, pending };
}

for (const [route, fields] of Object.entries({ picked: { answer_index: 0 }, typed: { answer_text: "Ship" }, key: { answer_text: "S" }, json: { answer_json: [0] } })) {
  test(`landing route: a signed-in agent tab cannot Ship by ${route}`, async () => {
    const w = await landingCard(route === "json" ? "multi" : "single");
    await expect(w.send(w.id, { status: "answered", answered_by: w.mark, ...fields })).rejects.toThrow(AGENT_TAB_REFUSED);
    await w.pending();
  });
}

for (const action of ["respondToGate", "startShip"]) test(`landing route: ${action} keeps the agent tab`, async () => {
  const w = await landingCard();
  const args = action === "respondToGate" ? [String(w.run), "S"] : [{ kind: "task", id: String(w.task) }, "press", String(w.id)];
  await expect(w.app.mutation(api.dispatch.dispatch, { action, args, result: { agent: true } })).rejects.toThrow(AGENT_TAB_REFUSED);
  await w.pending();
});

for (const route of ["dispatch", "resolve", "respondToGate"]) test(`landing route: an older signed-in app can Ship through ${route}`, async () => {
  const w = await landingCard();
  if (route === "dispatch") await w.send(w.id, { status: "answered", answer_index: 0 });
  else if (route === "resolve") await w.app.mutation(api.sessionDecisions.resolve, { decision_id: w.id, status: "answered", answer_index: 0 });
  else await w.app.mutation(api.dispatch.dispatch, { action: route, args: [String(w.run), "S"] });
  expect((await w.row(w.id)).answered_by).toEqual({ kind: "user", id: String(w.ada) });
});

test("landing route: a signed-in agent tab can Revise without a token stamp", async () => {
  const w = await landingCard();
  await w.send(w.id, { status: "answered", answer_index: 1, answered_by: w.mark });
  expect((await w.row(w.id)).answered_by).toEqual(w.mark);
});

test("landing route: an older token caller can Revise after a refused Ship", async () => {
  const w = await landingCard();
  const answer = (answer_index: number) => w.t.run((ctx) => answerCore(ctx as any, { userId: w.ada }, { decision_id: String(w.id), answer_index }));
  expect((await answer(0)).error).toContain("press it on the web or the phone");
  await w.pending();
  await answer(1);
  expect((await w.row(w.id)).answered_by).toEqual({ kind: "user", id: String(w.ada), by_token: true });
});

test("landing route: only whole free-text choices count", () => {
  const row = { options: [{ label: "Go ahead", route: "ship" }] } as any;
  const ships = (answer_text: string) => answersShip(row, { status: "answered", answer_text });
  for (const words of ["  ShIp ", " s ", " GO AHEAD "]) expect(ships(words)).toBe(true);
  for (const words of ["do not ship yet", "ship it tomorrow"]) expect(ships(words)).toBe(false);
});

for (const [kind, fields] of [
  ["multi", { answer_index: 0, answer_json: [1] }],
  ["rank", { answer_index: 0, answer_json: [] }],
  ["single", { answer_index: 99, answer_text: "S" }],
  ["single", { answer_index: 2, answer_text: "S" }],
  ["rank", { answer_index: 1, answer_json: [1, 0] }],
  ["single", { answer_index: -1 }],
  ["multi", { answer_json: [1, 1.5] }],
  ["rank", { answer_json: [1, 3] }],
] as const) test(`landing route: reject conflicting choices ${JSON.stringify(fields)}`, async () => {
  const w = await landingCard(kind, true);
  await expect(w.send(w.id, { status: "answered", answered_by: w.mark, ...fields })).rejects.toThrow(/tab of your own|out of range/);
  await w.pending();
  expect((await w.row(w.run)).gate_response).toBeUndefined();
});

test("landing route: a token cannot use a keyless choice to send a Ship key", async () => {
  const w = await landingCard("single", true);
  const out = await w.t.run((ctx) => answerCore(ctx as any, { userId: w.ada }, { decision_id: String(w.id), answer_index: 2, answer_text: "S" }));
  expect(out.error).toContain("press it on the web or the phone");
  await w.pending();
  expect((await w.row(w.run)).gate_response).toBeUndefined();
});

test("landing route: a person may choose Revise by list or add a note to Revise", async () => {
  const multi = await landingCard("multi");
  await multi.send(multi.id, { status: "answered", answer_json: [1] });
  expect((await multi.row(multi.id)).status).toBe("answered");
  const single = await landingCard();
  await single.send(single.id, { status: "answered", answer_index: 1, answer_text: "S" });
  expect((await single.row(single.run)).gate_response).toBe("R: S");
});

test("landing route: every answer routed to Ship needs a person", async () => {
  const w = await landingCard("single", true);
  const card = await w.row(w.id);
  const edges = (await w.row(w.run)).gate_choices;
  const mirror = gateMirror(card.options, edges);
  const user = { kind: "user" as const, id: String(w.ada), user_id: w.ada };
  const tab = { ...user, signed_in: true, agent_tab: true };
  await w.t.run(async (ctx) => {
    for (const kind of ["single", "multi", "rank", "form"]) {
      const row = { ...card, kind };
      for (const app of [true, false]) {
        let checked = 0;
        for (const answer_index of [undefined, 0, 1, 2, -1, 99])
          for (const answer_json of [undefined, [], [0], [1], [2], [1, 0], [0, 1], {}, { "[S]": "yes" }, { "S: a": "yes" }])
            for (const answer_text of [undefined, "S", "S: note", "Ship", "Revise", "Ask later", "do not ship yet", "ship it tomorrow"]) {
              const raw = { status: "answered" as const, answer_index, answer_json, answer_text };
              const verdict = app ? raw : normalizeVerdict(row, raw);
              if ("error" in verdict) continue;
              const gate = gateAnswerOf(verdict, answerLabel(row, verdict), mirror, edges);
              if (matchGateChoice(gate.response, gate.edges)?.key !== "S") continue;
              const refused = app ? await clientAnswerRefusal(ctx as any, row, tab, raw) : await answerRefusal(ctx as any, row, user, verdict);
              expect(refused, JSON.stringify({ kind, app, raw })).toBeTruthy();
              checked++;
            }
        expect(checked, JSON.stringify({ kind, app })).toBeGreaterThan(0);
      }
    }
  });
});

const shipChoices = [{ key: "S", label: "[S] Ship", target: "exit" }];
for (const key of ["[S]", "S: a"]) test(`a form field stays text: ${key}`, () => {
  const answer = { status: "answered" as const, answer_index: undefined, answer_json: { [key]: "yes" } };
  const label = answerLabel({ kind: "form", options: [] }, answer);
  const gate = gateAnswerOf(answer, label, [], shipChoices);
  expect(matchGateChoice(gate.response, gate.edges)).toBeUndefined();
  expect(ownWordsOf(gate.response)).toBe(`${key}=yes`);
});

for (const label of ["S: ask later", "[S] Wait", "S later"]) test(`an unbound option stays text: ${label}`, () => {
  const mirror = gateMirror([{ label }], shipChoices);
  expect(mirror[0].key).toBe("");
  const gate = gateAnswerOf({ answer_index: 0 }, label, mirror, shipChoices);
  expect(matchGateChoice(gate.response, gate.edges)).toBeUndefined();
  expect(ownWordsOf(gate.response)).toBe(label);
});

test("an explicit pick and ordinary labels retain their responses", () => {
  expect(gateAnswerOf({ answer_index: 0 }, "Ship", shipChoices, shipChoices).response).toBe("S");
  for (const label of ["Leave it", "env=prod; n=3"]) expect(gateAnswerOf({}, label, [], shipChoices).response).toBe(label);
});

test("a form stores its answer as words on the paused run", async () => {
  const w = await landingCard("form");
  const fields = [{ key: "[S]", label: "Size", type: "text" as const }];
  await w.t.run((ctx) => ctx.db.patch(w.id, { options: [], form: { fields } } as any));
  await w.send(w.id, { status: "answered", answer_json: { "[S]": "small" } }, true);
  const run = await w.row(w.run);
  expect(run.gate_response).toBe(OWN_WORDS_LEAD + "[S]=small");
  expect(matchGateChoice(run.gate_response, run.gate_choices)).toBeUndefined();
});

test("resuming restores a keyless option as words", async () => {
  const w = await landingCard();
  await w.t.run(async (ctx) => {
    await ctx.db.patch(w.id, { options: [{ label: "S later" }], gate_node_id: "gate", status: "answered", answer_index: 0, gate_routed_at: NOW } as any);
    const run = await ctx.db.get(w.run);
    const restored = await gateKeptOn(ctx, { ...run, gate_node_id: "gate", gate_decision_id: undefined, status: "running", node_statuses: [{ node_id: "gate", status: "completed" }] } as any, "next");
    expect(restored?.gate_response).toBe(OWN_WORDS_LEAD + "S later");
  });
});
