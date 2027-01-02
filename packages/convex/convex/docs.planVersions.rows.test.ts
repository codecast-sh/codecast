// What the server decides about a plan_mode version (plan_versions): each tool call id is held once for
// a person, the doc shows the newest call, a person's typing is kept before a version replaces it, a
// plan whose doc was removed stays removed, and the rows have the plan's readers.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { OTHER_TOKEN, TOKEN, world, plan } from "./docs.planVersions.testkit";

setDefaultTimeout(30_000);

const SHARED = { is_private: false, auto_shared: true };
const call = (id: string, at: number) => ({ tool_use_id: id, called_at: 1_700_000_000_000 + at * 1000 });
const kinds = (rows: any[]) => rows.map((r) => `${r.kind}:${r.content.match(/# Plan (\w+)/)?.[1]}`).sort();

describe("each version is its own row, and a tool call id is held once", () => {
  test("a version makes the doc, the plan and a row with the call, the text, its hash and who sent it", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    expect(one.plan_short_id).toBeTruthy();
    const [row] = await w.rows("plan_versions");
    expect(row).toMatchObject({ kind: "agent", tool_use_id: "toolu_1", called_at: 1_700_000_001_000, doc_id: one.id, user_id: w.ids.owner, conversation_id: w.first.id, session_id: w.first.session_id });
    expect(row.plan_id).toBe((await w.rows("plans"))[0]._id);
    expect(row.content).toBe((await w.rows("docs"))[0].content);
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("an update returns the plan's short id, which a CLI whose cache is lost has not kept", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    const two = await w.save("Two", call("toolu_2", 2));
    expect(two).toMatchObject({ updated: true, plan_short_id: one.plan_short_id });
    expect((await w.save("Three")).plan_short_id).toBe(one.plan_short_id);
  });

  test("an id already held does nothing, from the same session or another one", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 2));
    const again = await w.save("One", call("toolu_1", 1));
    const fromFork = await w.save("One", { ...call("toolu_1", 1), conversation_id: (await w.mkConv(SHARED)).session_id });
    expect(again).toMatchObject({ held: true, id: one.id });
    expect(fromFork).toMatchObject({ held: true, id: one.id });
    // Under a fork's own key the answer names no doc and no plan: they are the parent's.
    const underOwnKey = await w.save("One", { ...call("toolu_1", 1), source_file: "exitplan/conv-2/" });
    expect(underOwnKey).toEqual({ updated: true, held: true });
    expect(await w.rows("plan_versions")).toHaveLength(2);
    expect((await w.rows("docs"))[0].content).toContain("Plan Two");
    expect(await w.rows("plans")).toHaveLength(1);
  });

  test("an id is held for the person who sent it, not for another account", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    const sibling = await w.mkConv(SHARED);
    const mine = await w.t.mutation(api.docs.create, { api_token: OTHER_TOKEN, title: "", content: plan("One"), source: "plan_mode", conversation_id: sibling.session_id, source_file: "exitplan/conv-9/", ...call("toolu_1", 1) } as any).catch((e: Error) => e);
    expect(mine).not.toBeInstanceOf(Error);
    expect(await w.rows("plan_versions")).toHaveLength(2);
  });

  test("a call that names no id or no time replaces the text and holds no id, and the text it replaces is kept", async () => {
    const w = await world(SHARED);
    await w.save("One");
    await w.save("Two");
    await w.save("Three", { tool_use_id: "toolu_x" });
    await w.save("Four", { called_at: 5 });
    await w.save("Five", { tool_use_id: "toolu_y", called_at: Number.NaN });
    expect((await w.rows("docs"))[0].content).toContain("Plan Five");
    expect(kinds(await w.rows("plan_versions"))).toEqual(["edit:Four", "edit:One", "edit:Three", "edit:Two"]);
    expect(await w.rows("plans")).toHaveLength(1);
  });
});

describe("the doc shows the newest call", () => {
  test("a late older version is stored and never shown over a newer one, and does not retitle the plan", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 5));
    const late = await w.save("Three", call("toolu_3", 3));
    expect(late).toMatchObject({ updated: true, shown: false });
    expect((await w.rows("docs"))[0].content).toContain("Plan Two");
    expect((await w.rows("plans"))[0].title).toBe("Plan Two");
    expect(kinds(await w.rows("plan_versions"))).toEqual(["agent:One", "agent:Three", "agent:Two"]);
  });

  test("a version made at the same instant as the shown one does not replace it", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 1));
    expect((await w.rows("docs"))[0].content).toContain("Plan One");
    expect(await w.rows("plan_versions")).toHaveLength(2);
  });

  test("a newer call after a late one is shown again", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 5));
    await w.save("Zero", call("toolu_0", 1));
    await w.save("Two", call("toolu_2", 9));
    expect((await w.rows("docs"))[0].content).toContain("Plan Two");
  });
});

describe("what a person typed is kept before a version replaces it", () => {
  const edit = (w: Awaited<ReturnType<typeof world>>, text: string) => w.t.run(async (ctx) => {
    const [doc] = await ctx.db.query("docs").collect();
    await ctx.db.patch(doc._id, { content: text, updated_at: Date.now() });
  });

  test("the edited text becomes a row of its own, and the version replaces it", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    await edit(w, "# Plan One\n\nGoal: mine.\n\n- my step\n");
    await w.save("Two", call("toolu_2", 2));
    const rows = await w.rows("plan_versions");
    expect(rows.filter((r) => r.kind === "edit").map((r) => r.content)).toEqual(["# Plan One\n\nGoal: mine.\n\n- my step\n"]);
    expect((await w.rows("docs"))[0].content).toContain("Plan Two");
  });

  test("the edited text is kept when the version that replaces it names no call", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    await edit(w, "# Plan One\n\nGoal: mine.\n\n- my step\n");
    await w.save("Two");
    expect((await w.rows("plan_versions")).filter((r) => r.kind === "edit").map((r) => r.content)).toEqual(["# Plan One\n\nGoal: mine.\n\n- my step\n"]);
  });

  test("text an agent version already holds is not kept twice, and text no row holds (an older CLI's) is", async () => {
    const w = await world(SHARED);
    await w.save("Old");
    await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 2));
    expect(kinds(await w.rows("plan_versions"))).toEqual(["agent:One", "agent:Two", "edit:Old"]);
  });

  test("a late version replaces nothing, so nothing is kept", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 5));
    await edit(w, "# Plan One\n\nmine\n");
    await w.save("Zero", call("toolu_0", 1));
    expect((await w.rows("plan_versions")).filter((r) => r.kind === "edit")).toEqual([]);
    expect((await w.rows("docs"))[0].content).toContain("mine");
  });

  test("a version re-sent after the edit does nothing: the edit stays", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    await edit(w, "# Plan One\n\nmine\n");
    await w.save("One", call("toolu_1", 1));
    expect((await w.rows("docs"))[0].content).toContain("mine");
  });
});

describe("a plan whose doc a person deleted or archived stays that way", () => {
  test("a deleted doc is not made again, and no second plan appears", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: one.id });
    const next = await w.save("Two", call("toolu_2", 2));
    expect(next).toMatchObject({ gone: true, updated: false });
    expect(await w.rows("docs")).toHaveLength(0);
    expect(await w.rows("plans")).toHaveLength(1);
  });

  test("an archived doc keeps its text and its archive, and the version is not stored", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { archived_at: 5 }));
    const next = await w.save("Two", call("toolu_2", 2));
    expect(next).toMatchObject({ gone: true, updated: false });
    const [doc] = await w.rows("docs");
    expect(doc).toMatchObject({ archived_at: 5 });
    expect(doc.content).toContain("Plan One");
    expect(await w.rows("plan_versions")).toHaveLength(1);
  });

  test("deleting the doc deletes its rows", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 2));
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: one.id });
    expect(await w.rows("plan_versions")).toHaveLength(0);
  });
});

describe("a version row is read by the readers of its session's plan", () => {
  const list = (w: Awaited<ReturnType<typeof world>>, token: string, ref: Record<string, unknown>) => w.t.query(api.docs.planVersions, { api_token: token, ...ref } as any);

  test("a shared plan's rows are read by the team, newest call first", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    await w.save("Two", call("toolu_2", 2));
    const planId = (await w.rows("plans"))[0]._id;
    for (const token of [TOKEN, OTHER_TOKEN]) {
      expect((await list(w, token, { plan_id: planId })).map((r: any) => r.tool_use_id)).toEqual(["toolu_2", "toolu_1"]);
      expect((await list(w, token, { doc_id: one.id })).map((r: any) => r.tool_use_id)).toEqual(["toolu_2", "toolu_1"]);
    }
  });

  test("a private session's plan is read by its owner only: not by a teammate, with a plan id or a guessed doc id", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    const one = await w.save("One", call("toolu_1", 1));
    const planId = (await w.rows("plans"))[0]._id;
    expect(await list(w, TOKEN, { plan_id: planId })).toHaveLength(1);
    expect(await list(w, OTHER_TOKEN, { plan_id: planId })).toEqual([]);
    expect(await list(w, OTHER_TOKEN, { doc_id: one.id })).toEqual([]);
  });

  test("a version that made no plan (a text without a title) is read through its doc: by the owner, not by a teammate who guesses the doc id", async () => {
    const w = await world({ is_private: true, auto_shared: undefined, team_id: undefined });
    const one = await w.save("One", { ...call("toolu_1", 1), content: "just a step, no title" });
    expect(await w.rows("plans")).toHaveLength(0);
    expect(await list(w, TOKEN, { doc_id: one.id })).toHaveLength(1);
    expect(await list(w, OTHER_TOKEN, { doc_id: one.id })).toEqual([]);
  });

  test("a session made private after its versions hides them from the team too", async () => {
    const w = await world(SHARED);
    await w.save("One", call("toolu_1", 1));
    const planId = (await w.rows("plans"))[0]._id;
    expect(await list(w, OTHER_TOKEN, { plan_id: planId })).toHaveLength(1);
    await w.setPrivacy(w.first.id, true);
    expect(await list(w, OTHER_TOKEN, { plan_id: planId })).toEqual([]);
    expect(await list(w, TOKEN, { plan_id: planId })).toHaveLength(1);
  });

  test("a doc limited to its owner closes its versions to the plan's other readers, by either id, until it is opened again", async () => {
    const w = await world(SHARED);
    const one = await w.save("One", call("toolu_1", 1));
    const planId = (await w.rows("plans"))[0]._id;
    const limit = (off?: boolean) => w.t.withIdentity({ subject: `${w.ids.owner}|session` }).mutation(api.docLimits.limit, { id: one.id, confirm: true, ...(off ? { off } : {}) } as any);
    const lengths = async (token: string) => [(await list(w, token, { plan_id: planId })).length, (await list(w, token, { doc_id: one.id })).length];
    expect(await lengths(OTHER_TOKEN)).toEqual([1, 1]);
    await limit();
    await w.save("Two", call("toolu_2", 2));
    expect(await w.t.query(api.plans.get, { api_token: OTHER_TOKEN, short_id: (await w.rows("plans"))[0].short_id })).not.toBeNull();
    expect(await lengths(OTHER_TOKEN)).toEqual([0, 0]);
    expect(await lengths(TOKEN)).toEqual([2, 2]);
    await limit(true);
    expect(await lengths(OTHER_TOKEN)).toEqual([2, 2]);
  });

  test("no token reads nothing", async () => {
    const w = await world(SHARED);
    await expect(w.t.query(api.docs.planVersions, { api_token: "x".repeat(64), plan_id: (await (async () => { await w.save("One", call("toolu_1", 1)); return (await w.rows("plans"))[0]._id; })()) } as any)).rejects.toThrow();
  });
});
