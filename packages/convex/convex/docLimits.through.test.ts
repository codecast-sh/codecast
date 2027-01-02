// What a limited document would still show through something else: a plan and
// its public page, a proposal, a session's summary, a published page, a
// dashboard, and what a correction pass would open later.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { performSetIdleSummary } from "./idleSummary";
import { computeAnalysisOrg } from "./orgInit";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const LINK = "11111111-1111-4111-8111-111111111111";
const says = (value: unknown) => JSON.stringify(value ?? null).includes(SECRET);
const row = (w: World, table: string, fields: Record<string, unknown>) => w.t.run(async (ctx) => (await (ctx.db as any).insert(table, { created_at: 1, updated_at: 1, ...fields })) as any);
const own = (w: World) => `user:${w.ids.owner}`;
const team = (w: World) => `team:${w.ids.team}`;
const plan = (w: World, over: Record<string, unknown>): Promise<Id<"plans">> => row(w, "plans", { user_id: w.ids.owner, team_id: w.ids.team, workspace: team(w), short_id: "pl-1", title: "Pier plan", status: "active", source: "human", ...over });
const session = (w: World, open: boolean) => w.t.run(async (ctx) => {
  const conv = (await ctx.db.get(w.ids.conv))!;
  await patchConversationVisibility(ctx as any, conv, (open ? { is_private: false, auto_shared: true, team_visibility: "full" } : { is_private: true, auto_shared: false, team_visibility: "private" }) as any);
});

describe("a plan's public page", () => {
  const page = (w: World) => w.t.query(api.plans.getShared, { share_token: LINK });

  test("shows no text of a limited doc when the plan's session goes private under an old link", async () => {
    const w = await world({ linked: true });
    const id = await plan(w, { share_token: LINK, doc_id: w.ids.note, created_from_conversation_id: w.ids.conv });
    expect(says(await page(w))).toBe(true);
    await w.limit("owner", w.ids.note);
    await session(w, false);
    // The way in stands as it was found: the same key on both, and the link still on.
    expect(await w.get(id)).toMatchObject({ workspace: own(w), share_token: LINK });
    expect((await page(w))!.title).toBe("Pier plan");
    expect(says(await page(w))).toBe(false);
    await session(w, true);
    await w.limit("owner", w.ids.note, { off: true });
    expect(says(await page(w))).toBe(true);
  });

  test("shows none when a limited doc is attached to a plan that already has a link", async () => {
    const w = await world();
    const id = await plan(w, { share_token: LINK, workspace: own(w), team_id: undefined });
    await w.limit("owner", w.ids.note);
    await w.t.mutation(api.plans.update, { api_token: w.token("owner"), short_id: "pl-1", doc_id: w.ids.note });
    expect((await w.get(id)).doc_id).toBe(w.ids.note);
    expect(says(await page(w))).toBe(false);
  });

  test("goes on showing a personal doc that isn't limited", async () => {
    const w = await world();
    await w.patch(w.ids.note, { workspace: own(w), team_id: undefined });
    await plan(w, { share_token: LINK, workspace: own(w), team_id: undefined, doc_id: w.ids.note });
    expect(says(await page(w))).toBe(true);
  });
});

describe("a plan takes no words from a limited doc", () => {
  const seenBy = (w: World, who: Who) => w.t.query(api.plans.get, { api_token: w.token(who), short_id: "pl-1" });

  for (const named of ["the doc", "the plan"] as const) test(`an edit while the plan is its owner's alone, then its session is shared (${named} names the other)`, async () => {
    const w = await world({ linked: true });
    const id = await plan(w, { created_from_conversation_id: w.ids.conv, doc_id: w.ids.note });
    await w.patch(w.ids.note, { source: "plan_mode", doc_type: "plan", source_file: "/pier.md", content: "# Pier\n\nPlanks.", ...(named === "the doc" ? { plan_id: id } : {}) });
    await session(w, false);
    await w.limit("owner", w.ids.note);
    if (named === "the doc") expect((await w.post("owner", "/cli/docs/patch", { id: w.ids.note, old_string: "# Pier", new_string: `# The ${SECRET} pier\n\nIts ${SECRET} hull.` })).status).toBe(200);
    const saved = await w.post("owner", "/cli/docs/create", { title: "Pier", content: `# The ${SECRET} pier\n\nThe ${SECRET} hull.`, source: "plan_mode", source_file: "/pier.md", workspace: "personal" });
    expect(saved.body).toMatchObject({ updated: true, id: w.ids.note });
    await session(w, true);
    expect((await w.get(id)).workspace).toBe(team(w));
    expect(((await seenBy(w, "member")) as any).title).toBe("Pier plan");
    expect(says(await seenBy(w, "member"))).toBe(false);
  });

  test("none is made from it, and one is once it is open", async () => {
    const w = await world();
    await w.limit("owner", w.ids.note);
    await expect(w.as("owner").mutation(api.docs.webPromoteToPlan, { doc_id: w.ids.note })).rejects.toThrow(/limited to its owner, so no plan/);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("plans").collect()).length)).toBe(0);
    await w.limit("owner", w.ids.note, { off: true });
    expect(await w.as("owner").mutation(api.docs.webPromoteToPlan, { doc_id: w.ids.note })).toHaveProperty("plan_id");
  });

  test("the command names the plans that may hold words from before, and leaves them as they are", async () => {
    const w = await world();
    await plan(w, { doc_id: w.ids.note, title: `The ${SECRET} pier` });
    const back = await plan(w, { short_id: "pl-2" });
    await w.patch(w.ids.note, { plan_id: back });
    await plan(w, { short_id: "pl-3" });
    await plan(w, { short_id: "pl-4", user_id: w.ids.member, workspace: `user:${w.ids.member}`, doc_id: w.ids.note });
    const plans = () => w.t.run(async (ctx) => ctx.db.query("plans").collect());
    const before = await plans();
    const out = await w.limit("owner", w.ids.note);
    expect(out.plans).toEqual(["pl-1", "pl-2"]);
    expect(out.public_plans).toBeUndefined();
    expect(await plans()).toEqual(before);
  });
});

test("the command says which plans with its words have a public page", async () => {
  const w = await world({ linked: true });
  await plan(w, { doc_id: w.ids.note, share_token: LINK });
  await plan(w, { doc_id: w.ids.note, short_id: "pl-2" });
  // Its page showed the doc itself, so that link goes off with the limit.
  await plan(w, { doc_id: w.ids.note, short_id: "pl-3", workspace: own(w), share_token: LINK.replace("1111", "2222") });
  expect(await w.limit("owner", w.ids.note)).toMatchObject({ plans: ["pl-1", "pl-2", "pl-3"], public_plans: ["pl-1"], plan_link_off: "pl-3" });
});

describe("a team proposal and a limited charter", () => {
  const propose = (w: World) => w.t.mutation(api.orgProposals.create, {
    api_token: w.token("owner"), team_id: w.ids.team, title: "Trim the charter", summary_md: "One passage.", mode: "review",
    changes: [{ change: { kind: "charter_edit", handle: "harbor", edits: [{ op: "replace", before: `${SECRET} afloat`, after: "boat afloat" }] }, rationale: "Shorter", evidence: [], confidence: "high" }],
  } as any) as Promise<any>;

  test("a quote is refused in plain words, for its owner too, and taken once it is open", async () => {
    const w = await world();
    await w.limit("owner", w.ids.charter);
    await expect(propose(w)).rejects.toThrow(/@harbor's charter is limited to its owner, so a proposal can't quote it/);
    expect(await w.t.run(async (ctx) => (await ctx.db.query("org_proposals").collect()).length)).toBe(0);
    await w.limit("owner", w.ids.charter, { off: true });
    expect((await propose(w)).short_id).toMatch(/^op-/);
  });

  test("a review is not handed its words to write a proposal from", async () => {
    const w = await world();
    const seen = () => w.t.run(async (ctx) => computeAnalysisOrg(ctx as any, w.ids.owner, w.ids.team, Date.now(), { projects: [], plans: [], latest_event: null }));
    expect(says((await seen() as any).org.roles)).toBe(true);
    await w.limit("owner", w.ids.charter);
    expect(says((await seen() as any).org.roles)).toBe(false);
  });
});

describe("the idle summary of a role's session", () => {
  test("goes when the brief is limited, and no new one is written until it is open", async () => {
    const w = await world();
    await w.patch(w.ids.standing, { idle_summary: `On course with the ${SECRET}`, settle_verdict: "needs_input", settle_ask: { need: "answer", text: `Which ${SECRET}?` } });
    await w.limit("owner", w.ids.brief);
    const now = async () => { const { idle_summary, settle_ask, settle_verdict } = await w.get(w.ids.standing); return { idle_summary, settle_ask, settle_verdict }; };
    expect(await now()).toEqual({ idle_summary: undefined, settle_ask: undefined, settle_verdict: "needs_input" });
    const write = () => w.t.run(async (ctx) => performSetIdleSummary(ctx, { conversation_id: w.ids.standing, idle_summary: `The ${SECRET} is dry`, settle_verdict: "done", silent: true }));
    await write();
    expect(await now()).toEqual({ idle_summary: undefined, settle_ask: undefined, settle_verdict: "done" });
    await w.limit("owner", w.ids.brief, { off: true });
    await write();
    expect((await now()).idle_summary).toBe(`The ${SECRET} is dry`);
  });
});

test("the workspace sweep never opens a limited doc wider than it was", async () => {
  const w = await world();
  await w.patch(w.ids.note, { workspace: own(w) });
  await w.limit("owner", w.ids.note);
  const before = await w.get(w.ids.note);
  expect((await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true })).findings).toEqual([]);
  expect(await w.get(w.ids.note)).toEqual(before);
  await w.limit("owner", w.ids.note, { off: true });
  expect((await w.get(w.ids.note)).workspace).toBe(own(w));
  expect(await w.as("member").query(api.docs.webGet, { id: w.ids.note })).toBeNull();
});

describe("a limited sheet's cells", () => {
  /** A personal sheet with one cell, and a page of its owner's that shows it. */
  async function sheets(over: Record<string, unknown> = {}) {
    const w = await world({ linked: true });
    const sheet: Id<"docs"> = await row(w, "docs", { user_id: w.ids.owner, workspace: own(w), title: "Planks", content: "", doc_type: "sheet", source: "human", ...over });
    await w.as("owner").mutation(api.liveArtifacts.apply, { doc_id: sheet, layer: "main", ops: [{ k: "tab:s1", put: { kind: "tab", name: "Wood", order: 0 } }, { k: "c:s1!A1", put: { kind: "cell", input: "Plank" } }, { k: "c:s1!A2", put: { kind: "cell", input: SECRET } }] } as any);
    const storage = await w.t.run(async (ctx) => ctx.storage.store(new Blob(["<html><head></head><body></body></html>"], { type: "text/html" })));
    const publish = async (slug: string, extra: Record<string, unknown> = {}, workspace = own(w)) => {
      const page: Id<"artifacts"> = await row(w, "artifacts", { slug, user_id: w.ids.owner, title: slug, storage_id: storage, size: 10, version: 1, ...extra });
      const now = Date.now();
      await row(w, "page_queries", {
        artifact_id: page, query_id: "wood", position: 0, reader: "sheet", args_json: JSON.stringify({ doc: `https://codecast.sh/docs/${sheet}`, range: "Wood!A1:A2", header: true }), query_text: "cells", owner_user_id: w.ids.owner, workspace,
        refresh_ms: 3_600_000, refreshed_at: now, attempted_at: now, result_json: JSON.stringify({ columns: ["Plank"], rows: [[SECRET]] }),
      });
      return page;
    };
    const visit = async (slug: string) => { const res = await w.t.fetch(`/cli/a/${slug}/_data`, { method: "GET" }); expect(res.status).toBe(200); return ((await res.json()) as any).queries.wood; };
    const command = async (slug: string, refresh = false) => ((await w.t.action(api.pageData.forCli, { api_token: w.token("owner"), target: slug, ...(refresh ? { refresh } : {}) })) as any);
    const decide = (slug: string) => row(w, "session_decisions", { short_id: "sd-7", user_id: w.ids.owner, team_id: w.ids.team, conversation_id: w.ids.conv, session_id: "sess-linked", question: "Which wood?", options: [{ label: "This" }], blocking: true, status: "pending", report_slug: slug });
    return { ...w, sheet, publish, visit, command, decide };
  }

  test("leave a published page, the ones read before the limit too, stay in its owner's command, and come back", async () => {
    const w = await sheets();
    await w.publish("woodpage01");
    expect((await w.visit("woodpage01")).rows).toEqual([[SECRET]]);
    expect(await w.limit("owner", w.sheet)).toMatchObject({ changed: true, pages: ["woodpage01"] });
    expect(await w.visit("woodpage01")).toMatchObject({ columns: [], rows: [], error: "This sheet is limited to its owner" });
    expect(says(await w.command("woodpage01"))).toBe(true);
    expect(says(await w.command("woodpage01", true))).toBe(true);
    expect(says(await w.visit("woodpage01"))).toBe(false);
    await w.limit("owner", w.sheet, { off: true });
    expect((await w.visit("woodpage01")).rows).toEqual([[SECRET]]);
  });

  test("leave a teammate's page and command that show a sheet of the team", async () => {
    const w = await sheets();
    await w.patch(w.sheet, { workspace: team(w), team_id: w.ids.team });
    await w.publish("woodpage02", { user_id: w.ids.member }, team(w));
    const theirs = () => w.t.action(api.pageData.forCli, { api_token: w.token("member"), target: "woodpage02" });
    expect(says(await theirs())).toBe(true);
    expect((await w.limit("owner", w.sheet)).pages).toEqual(["woodpage02"]);
    expect(says(await w.visit("woodpage02"))).toBe(false);
    expect(says(await theirs())).toBe(false);
  });

  test("leave a page the owner may not open, which the command doesn't name", async () => {
    const w = await sheets();
    await w.patch(w.sheet, { workspace: team(w), team_id: w.ids.team });
    await w.publish("woodpage07", { user_id: w.ids.member, card_gate: [] }, team(w));
    expect((await w.limit("owner", w.sheet)).pages).toBeUndefined();
  });

  test("the command says so when there were more pages than one call reads", async () => {
    const w = await sheets();
    const page = await w.publish("woodpage08");
    const [query] = await w.t.run(async (ctx) => ctx.db.query("page_queries").withIndex("by_artifact", (q) => q.eq("artifact_id", page)).collect());
    const { _id, _creationTime, ...rest } = query;
    for (let i = 0; i < 26; i++) await row(w, "page_queries", { ...rest, query_id: `wood${i}`, result_json: "x".repeat(250_000) });
    expect(await w.limit("owner", w.sheet)).toMatchObject({ changed: true, pages: ["woodpage08"], pages_unread: true });
  });

  test("stay on a decision's page, and one filed on a decision after the limit does not get them back", async () => {
    const w = await sheets();
    await w.publish("woodpage03");
    await w.publish("woodpage04");
    await w.publish("woodpage05", { card_gate: [] });
    await w.decide("woodpage03");
    const before = await w.visit("woodpage03");
    expect(await w.limit("owner", w.sheet)).toMatchObject({ pages: ["woodpage04", "woodpage05"], decision_pages: ["woodpage03"] });
    expect(await w.visit("woodpage03")).toEqual(before);
    await w.decide("woodpage04");
    expect(says(await w.visit("woodpage04"))).toBe(false);
  });

  test("on a decision's page are those it had: one written after the limit shows only once the sheet is open again", async () => {
    for (const where of ["personal", "team"] as const) {
      const w = await sheets();
      if (where === "team") await w.patch(w.sheet, { workspace: team(w), team_id: w.ids.team });
      const page = await w.publish("woodpage06", {}, where === "team" ? team(w) : own(w));
      await w.decide("woodpage06");
      await w.limit("owner", w.sheet);
      await w.as("owner").mutation(api.liveArtifacts.apply, { doc_id: w.sheet, layer: "main", ops: [{ k: "c:s1!A2", put: { kind: "cell", input: "Newer" } }] } as any);
      const query = async () => (await w.t.run(async (ctx) => ctx.db.query("page_queries").withIndex("by_artifact", (q) => q.eq("artifact_id", page)).collect()))[0];
      await w.patch((await query())._id, { refreshed_at: 1, attempted_at: 1 });
      const settled = async () => { await new Promise((done) => setTimeout(done, 20)); await w.t.finishInProgressScheduledFunctions(); };
      const queued = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).length);
      const before = await queued();
      expect(await w.visit("woodpage06")).toMatchObject({ rows: [[SECRET]], stale: false, refreshing: false });
      expect(await queued()).toBe(before);
      await settled();
      expect((await query()).lease_until).toBeUndefined();
      await w.command("woodpage06", true);
      const stamped = (await query()).refreshed_at;
      expect(await w.t.mutation(internal.pageData.claimRefresh, { artifact_id: page, force: true })).toEqual([]);
      expect((await query()).refreshed_at).toBe(stamped);
      expect((await w.visit("woodpage06")).rows).toEqual([[SECRET]]);
      await w.limit("owner", w.sheet, { off: true });
      await w.patch((await query())._id, { refreshed_at: 1, attempted_at: 1 });
      await w.visit("woodpage06");
      await settled();
      expect((await w.visit("woodpage06")).rows).toEqual([["Newer"]]);
    }
  });

  test("leave a dashboard for everybody but its owner, its share link and a run by hand included", async () => {
    const w = await sheets();
    await w.patch(w.sheet, { workspace: team(w), team_id: w.ids.team });
    const board: Id<"docs"> = await row(w, "docs", { user_id: w.ids.owner, team_id: w.ids.team, workspace: team(w), title: "Yard", content: "", doc_type: "dashboard", source: "human", share_token: LINK });
    await w.as("owner").mutation(api.liveArtifacts.apply, { doc_id: board, layer: "main", ops: [{ k: "b:1", put: { kind: "table", order: 1, title: "Wood", query: { source: "sheet", args: { doc: String(w.sheet), range: "Wood!A1:A2" } } } }] } as any);
    const { dashboard } = await import("@codecast/shared/artifacts");
    const q: any = { source: "sheet", args: { doc: String(w.sheet), range: "Wood!A1:A2" } };
    const qkey = dashboard.queryKey(q);
    const now = Date.now();
    await row(w, "data_queries", { doc_id: board, qkey, source: "sheet", args_json: JSON.stringify({ ...q.args, header: true }), query_text: "cells", owner_user_id: w.ids.owner, workspace: team(w), refresh_ms: 3_600_000, refreshed_at: now, wanted_at: now, result_json: JSON.stringify({ columns: ["Plank"], rows: [[SECRET]] }) });
    const shown = (who: Who) => w.as(who).query(api.dataQueries.results, { doc_id: board });
    const byLink = () => w.t.query(api.dataQueries.results, { doc_id: board, share_token: LINK });
    const inCommand = (who: Who) => w.t.query(internal.dataQueries.resultsForUser, { user_id: w.ids[who], doc_id: board });
    const sources = (who: Who) => w.as(who).query(api.dataQueries.sources, { doc_id: board });
    for (const got of [await shown("member"), await byLink(), await inCommand("member")]) expect(says(got)).toBe(true);
    expect(JSON.stringify(await sources("member"))).toContain("Planks");
    await w.limit("owner", w.sheet);
    for (const got of [await shown("member"), await shown("admin"), await byLink(), await inCommand("member")]) {
      expect(says(got)).toBe(false);
      expect((got as any)[0]).toMatchObject({ rows: [], error: "This sheet is limited to its owner" });
    }
    expect(says(await shown("owner"))).toBe(true);
    await expect(w.as("member").action(api.dataQueries.rerun, { doc_id: board, qkey })).rejects.toThrow(/limited to its owner/);
    await w.limit("owner", w.sheet, { off: true });
    expect(says(await shown("member"))).toBe(true);
  });

  test("and its name leaves the list a named reader of a personal dashboard picks sources from", async () => {
    const w = await sheets();
    const board: Id<"docs"> = await row(w, "docs", { user_id: w.ids.owner, workspace: own(w), title: "Yard", content: "", doc_type: "dashboard", source: "human", readers: [w.ids.member] });
    const list = async (who: Who) => JSON.stringify(await w.as(who).query(api.dataQueries.sources, { doc_id: board }));
    expect(await list("member")).toContain("Planks");
    await w.limit("owner", w.sheet);
    expect(await list("member")).not.toContain("Planks");
    expect(await list("owner")).toContain("Planks");
  });
});
