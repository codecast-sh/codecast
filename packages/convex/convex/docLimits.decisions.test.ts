import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { cardWords } from "./decisionReexplain";
import { shownDecisionDoc } from "./lib/limitedDoc";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";
import { CLOSED_DECISION_DOC } from "@codecast/shared/contracts/changeCard";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const says = (value: unknown) => JSON.stringify(value ?? null).includes(SECRET);
const row = (w: World, table: string, fields: Record<string, unknown>) => w.t.run(async (ctx) => (await (ctx.db as any).insert(table, { created_at: 1, updated_at: 1, ...fields })) as any);
const CLOSED = { title: CLOSED_DECISION_DOC, content: CLOSED_DECISION_DOC };
const OPEN = { title: `The ${SECRET} plan`, content: `All about the ${SECRET}` };

/** A question asked in the owner's session, with a document. `personal`: a private session, so only its people read it. */
async function asked(opts: { personal?: boolean; people?: Who[]; status?: string } = {}) {
  const w = await world({ linked: true });
  const team = w.ids.team;
  if (opts.personal) await w.patch(w.ids.conv, { is_private: true, auto_shared: false, team_visibility: undefined });
  const doc: Id<"docs"> = await row(w, "docs", { ...OPEN, user_id: w.ids.owner, team_id: opts.personal ? undefined : team, workspace: opts.personal ? `user:${w.ids.owner}` : `team:${team}`, doc_type: "decision", source: "agent", conversation_id: w.ids.conv });
  const decision: Id<"session_decisions"> = await row(w, "session_decisions", {
    short_id: "sd-7", user_id: w.ids.owner, team_id: team, conversation_id: w.ids.conv, session_id: "sess-linked", question: "Paint the pier?", context_md: "It is grey.",
    options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: opts.status ?? "pending", kind: "single", doc_id: doc,
    asked_user_ids: (opts.people ?? ["owner", "member", "admin"]).map((p) => w.ids[p]),
  });
  return { ...w, doc, decision };
}
type Asked = Awaited<ReturnType<typeof asked>>;

/** Every answer that carries a decision's document, as `who` gets it. */
async function reads(w: Asked, who: Who) {
  const one: any = await w.as(who).query(api.sessionDecisions.getWithDoc, { decision_id: "sd-7" });
  const many: any = await w.as(who).query(api.sessionDecisions.getWithDocMany, { decision_ids: [w.decision] });
  const shown = await w.post(who, "/cli/decide/show", { decision_id: "sd-7" });
  expect(shown.status).toBe(200);
  const listed = await w.post(who, "/cli/decide", { action: "ls" });
  const words = await w.t.run(async (ctx) => cardWords(ctx, (await ctx.db.get(w.decision))!, w.ids[who]));
  return { one, many: many[0], show: shown.body, words, everything: [one, many, shown.body, listed.body, words] };
}
async function expectOpen(w: Asked, who: Who) {
  const r = await reads(w, who);
  for (const d of [r.one, r.many, r.show]) expect(d.doc).toMatchObject({ _id: w.doc, ...OPEN });
  expect(r.words).toBe(`It is grey.\n\n${OPEN.content}`);
}
async function expectClosed(w: Asked, who: Who) {
  const r = await reads(w, who);
  for (const d of [r.one, r.many, r.show]) expect(d.doc).toEqual({ _id: w.doc, ...CLOSED, updated_at: 1 });
  expect(r.words).toBe(`It is grey.\n\n${CLOSED_DECISION_DOC}`);
  expect(says(r.everything)).toBe(false);
}

describe("a decision's limited document", () => {
  test("another member and the team admin get the fixed words, the owner title and text, and all of them after it is opened again", async () => {
    const w = await asked();
    for (const who of ["owner", "member", "admin"] as const) await expectOpen(w, who);
    await w.limit("owner", w.doc);
    await expectOpen(w, "owner");
    for (const who of ["member", "admin"] as const) await expectClosed(w, who);
    await w.limit("owner", w.doc, { off: true });
    for (const who of ["owner", "member", "admin"] as const) await expectOpen(w, who);
  });

  test("somebody who is only asked reads an unlimited personal document as ever, and the fixed words once it is limited", async () => {
    const w = await asked({ personal: true, people: ["member"] });
    expect(await w.as("member").query(api.docs.webGet, { id: w.doc }).catch(() => null)).toBeNull();
    const before = (await w.get(w.doc)).workspace;
    await expectOpen(w, "member");
    await w.limit("owner", w.doc);
    expect((await w.get(w.doc)).workspace).toBe(before);
    await expectClosed(w, "member");
    await expectOpen(w, "owner");
    await w.limit("owner", w.doc, { off: true });
    await expectOpen(w, "member");
  });

  test("with nobody asking there is neither title nor text", async () => {
    const w = await asked();
    const nobody = () => w.t.run(async (ctx) => shownDecisionDoc(ctx, (await ctx.db.get(w.decision))!, null));
    expect(await nobody()).toMatchObject(OPEN);
    await w.limit("owner", w.doc);
    expect(await nobody()).toMatchObject(CLOSED);
  });

  test("a rewrite a reader had made from the text is not shown to them any more, and no new one is made from it", async () => {
    const w = await asked();
    await w.as("member").mutation(internal.decisionReexplain.requestAsCaller as any, { decision: "sd-7", style: "simpler", client_id: "c1" });
    const ref = { id: w.decision, user_id: w.ids.member, client_id: "c1" };
    const taken: any = await w.t.mutation(internal.decisionReexplain.claim, ref);
    expect(says(taken.words)).toBe(true);
    await w.t.mutation(internal.decisionReexplain.settle, { ...ref, text: `In short: ${SECRET}`, from: taken.words });
    const mine = async () => ((await w.as("member").query(api.sessionDecisions.getWithDoc, { decision_id: "sd-7" })) as any).decision.reexplain;
    expect(await mine()).toMatchObject({ status: "done", text: `In short: ${SECRET}` });
    await w.limit("owner", w.doc);
    expect(await mine()).toMatchObject({ status: "cleared" });
    expect(says(await mine())).toBe(false);
    await w.as("member").mutation(internal.decisionReexplain.requestAsCaller as any, { decision: "sd-7", style: "simpler", client_id: "c2" });
    const next: any = await w.t.mutation(internal.decisionReexplain.claim, { ...ref, client_id: "c2" });
    expect(next.words).toBe(`It is grey.\n\n${CLOSED_DECISION_DOC}`);
    // A rewrite under way when it was limited does not land.
    await w.t.mutation(internal.decisionReexplain.settle, { ...ref, client_id: "c2", text: `In short: ${SECRET}`, from: taken.words });
    expect(await mine()).toMatchObject({ status: "failed" });
  });

  test("a line's card asked as the decision shows it the same way", async () => {
    const w = await asked();
    const task = await row(w, "tasks", { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, project_id: w.ids.project, short_id: "ct-7", title: "Grey pier", status: "open", source: "human", priority: "medium", task_type: "task" });
    const flow = await row(w, "workflows", { user_id: w.ids.owner, team_id: w.ids.team, name: "pier", slug: "pier", nodes: [], edges: [], source: "digraph {}" });
    const run = await row(w, "workflow_runs", { workflow_id: flow, user_id: w.ids.owner, team_id: w.ids.team, task_id: task, status: "paused", gate_node_id: "ask", node_statuses: [] });
    await row(w, "trial_cards", { project_id: w.ids.project, workspace: `team:${w.ids.team}`, team_id: w.ids.team, task_id: task, run_id: run, node_id: "ask", short_id: "tc-1", kind: "gate", question: "Paint the pier?", options: [], status: "waiting", decision_id: w.decision });
    const card = async (who: Who) => ((await w.as(who).query(api.lineTrial.cards, { workspace: "team", team_id: w.ids.team } as any)) as any[])[0];
    expect((await card("member")).doc_md).toBe(OPEN.content);
    await w.limit("owner", w.doc);
    expect((await card("owner")).doc_md).toBe(OPEN.content);
    for (const who of ["member", "admin"] as const) {
      expect((await card(who)).doc_md).toBe(CLOSED_DECISION_DOC);
      expect(says(await card(who))).toBe(false);
    }
  });

  test("its owner's new words go into the same document, and nobody else's go over it", async () => {
    const w = await asked();
    await w.limit("owner", w.doc);
    const edit = (who: Who, doc_md: string) => w.t.mutation(api.sessionDecisions.edit, { api_token: w.token(who), decision_id: "sd-7", doc_md });
    expect(((await edit("owner", `More ${SECRET}`)) as any).doc_id).toBe(w.doc);
    expect((await w.get(w.doc)).content).toBe(`More ${SECRET}`);
    // The decision passes to another account, whose session writes the next version.
    await w.patch(w.decision, { user_id: w.ids.member });
    const other: any = await edit("member", "The boards are dry");
    expect(other.doc_id).not.toBe(w.doc);
    expect((await w.get(w.doc)).content).toBe(`More ${SECRET}`);
    expect((await reads(w, "member")).one.doc.content).toBe("The boards are dry");
  });

  test("the pages published with it open for the same people as before", async () => {
    const w = await asked();
    await row(w, "artifacts", { user_id: w.ids.owner, team_id: w.ids.team, slug: "pier-page", title: "The pier", kind: "html", content: "<p>Grey boards</p>", version: 1, visibility: "public" });
    await w.patch(w.decision, { report_slug: "pier-page" });
    const page = () => w.t.run(async (ctx) => { const { _id, ...a } = (await ctx.db.query("artifacts").collect())[0] as any; return a; });
    const { decisionPageTeam } = await import("./lib/decisionTeam");
    const team = () => w.t.run(async (ctx) => decisionPageTeam(ctx, (await ctx.db.get(w.decision))!));
    const before = { page: await page(), team: await team() };
    expect(before.team).toBe(w.ids.team);
    await w.limit("owner", w.doc);
    expect({ page: await page(), team: await team() }).toEqual(before);
    const one: any = await w.as("member").query(api.sessionDecisions.getWithDoc, { decision_id: "sd-7" });
    expect(one.decision.report_slug).toBe("pier-page");
  });
});

describe("cast doc limit names the decisions a document is attached to", () => {
  test("those its caller may read, without asking for --yes, and their rows stay as they are", async () => {
    const w = await asked();
    const { _id, _creationTime, ...copy } = await w.t.run(async (ctx) => (await ctx.db.get(w.decision)) as any);
    await row(w, "session_decisions", { ...copy, short_id: "sd-8", context_md: `Because of the ${SECRET}`, status: "answered", answer_text: `Mind the ${SECRET}` });
    // Another person's private question that points at the same document.
    const theirs = await row(w, "conversations", { user_id: w.ids.member, session_id: "sess-max", agent_type: "claude_code", status: "active", is_private: true, message_count: 1, started_at: 1 });
    await row(w, "session_decisions", { ...copy, short_id: "sd-9", user_id: w.ids.member, conversation_id: theirs, session_id: "sess-max", asked_user_ids: [w.ids.member] });
    await row(w, "session_decisions", { ...copy, short_id: "sd-10", doc_id: undefined });
    const rows = () => w.t.run(async (ctx) => ctx.db.query("session_decisions").collect());
    const before = await rows();
    const res = await w.post("owner", "/cli/docs/limit", { id: w.doc });
    expect(res.body).toMatchObject({ limited: true, changed: true, decisions: ["sd-7", "sd-8"] });
    expect(await rows()).toEqual(before);
  });

  test("also in the answer that asks for --yes; a document of no decision has none", async () => {
    const w = await asked();
    const own = await world({ sessionRunsAs: "member" });
    const conv = await row(own, "conversations", { user_id: own.ids.owner, team_id: own.ids.team, session_id: "s", agent_type: "claude_code", status: "active", message_count: 1, started_at: 1 });
    await row(own, "session_decisions", { short_id: "sd-3", user_id: own.ids.owner, conversation_id: conv, session_id: "s", question: "Now?", options: [{ label: "Yes" }], blocking: true, status: "pending", doc_id: own.ids.brief });
    expect(await own.limit("owner", own.ids.brief)).toMatchObject({ needs_confirmation: true, changed: false, decisions: ["sd-3"] });
    expect(await w.limit("owner", w.ids.note)).not.toHaveProperty("decisions");
  });
});
