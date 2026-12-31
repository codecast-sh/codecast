// A round points at a plan version (plan_versions) and keeps no text or hash of its own: the version row never changes, and
// whoever reads the round reads exactly its words. The rows are written by the function every version goes through
// (lib/docBody insertPlanVersion). The world is planReview.testkit.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { FOLDER, TOKEN, text, world } from "./planReview.testkit";

setDefaultTimeout(60_000);

type World = Awaited<ReturnType<typeof world>>;
const versions = (w: World) => w.rows("plan_versions");
const save = (w: World, body: string, over: Record<string, unknown> = {}) => w.t.mutation(api.docs.create, { api_token: TOKEN, title: "", content: body, source: "plan_mode", conversation_id: "s1", project_path: FOLDER, source_file: "exitplan/conv-1/", ...over } as any);

describe("a round of a file points at a version of the plan's doc", () => {
  test("the version holds the file's text and its hash, the round holds neither, and the card names the same hash", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const [round] = await w.rows("plan_rounds");
    expect(Object.keys(round)).not.toContain("text");
    expect(Object.keys(round)).not.toContain("hash");
    const [version] = await versions(w);
    expect(round.version_id).toEqual(version._id);
    expect(version).toMatchObject({ kind: "agent", content: text("one"), hash: one.hash, conversation_id: w.ids.conv });
    expect(version.tool_use_id).toBeUndefined();
    expect(String(version.plan_id)).toBe(String(one.plan_id));
    expect(String(version.doc_id)).toBe(String((await w.rows("docs"))[0]._id));
  });

  test("the same text is one round and one row, a text that comes back reuses the row it had, and no row is ever changed", async () => {
    const w = await world();
    await w.ask(text("one"));
    await w.ask(text("one"));
    const first = (await versions(w)).map((v) => ({ ...v }));
    expect(first).toHaveLength(1);
    const one = await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { status: "withdrawn" } as any));
    const three = await w.ask(text("one"));
    expect(three.round).toBe(3);
    const rounds = await w.rounds();
    expect(rounds.map((r) => r.text)).toEqual([text("one"), text("two"), text("one")]);
    expect(String(rounds[2].version_id)).toBe(String(rounds[0].version_id));
    const all = await versions(w);
    expect(all.filter((v) => v.kind === "agent")).toHaveLength(2);
    expect(all.find((v) => String(v._id) === String(first[0]._id))).toEqual(first[0]);
  });

  test("text a person typed before a round replaces it stays as an edit row, and the round points at the agent's text", async () => {
    const w = await world();
    await w.ask(text("one"));
    await w.t.run(async (ctx) => { const doc = (await ctx.db.query("docs").collect())[0]; await ctx.db.patch(doc._id, { content: "# Rollout\n\nTyped in the app." }); });
    await w.ask(text("two"));
    const all = await versions(w);
    expect(all.filter((v) => v.kind === "edit").map((v) => v.content)).toEqual(["# Rollout\n\nTyped in the app."]);
    expect((await w.rounds()).map((r) => [r.round, r.text])).toEqual([[1, text("one")], [2, text("two")]]);
  });
});

describe("a round of a plan-mode plan points at the version that save wrote", () => {
  test("a version with its tool call is the agent row the round points at, and no second row is made", async () => {
    const w = await world();
    await save(w, text("one"), { tool_use_id: "toolu_1", called_at: 1000 });
    await save(w, text("two"), { tool_use_id: "toolu_2", called_at: 2000 });
    const rows = await versions(w);
    expect(rows.map((v) => [v.kind, v.tool_use_id])).toEqual([["agent", "toolu_1"], ["agent", "toolu_2"]]);
    const rounds = await w.rounds();
    expect(rounds.map((r) => [r.round, r.text])).toEqual([[1, text("one")], [2, text("two")]]);
    expect(rounds.map((r) => String(r.version_id))).toEqual(rows.map((v) => String(v._id)));
  });

  test("a call already held makes no round, and a late one is stored and makes none", async () => {
    const w = await world();
    await save(w, text("one"), { tool_use_id: "toolu_1", called_at: 1000 });
    await save(w, text("one"), { tool_use_id: "toolu_1", called_at: 1000 });
    await save(w, text("zero"), { tool_use_id: "toolu_0", called_at: 500 });
    expect((await w.rounds()).map((r) => r.text)).toEqual([text("one")]);
    expect(await versions(w)).toHaveLength(2);
  });

  test("a version whose call names no id holds no row, as docs.create keeps it, so it makes no round: a round with no text is nothing", async () => {
    const w = await world();
    await save(w, text("one"), { tool_use_id: "toolu_1", called_at: 1000 });
    await save(w, text("two"));
    expect((await w.rounds()).map((r) => r.text)).toEqual([text("one")]);
    expect((await versions(w)).map((v) => [v.kind, v.content])).toEqual([["agent", text("one")]]);
    // What it replaced, when no row held it, is kept as an edit row by the next version, and still no round is made from it.
    await save(w, text("three"), { tool_use_id: "toolu_3", called_at: 3000 });
    expect((await w.rounds()).map((r) => r.text)).toEqual([text("one"), text("three")]);
    expect((await versions(w)).filter((v) => v.kind === "edit").map((v) => v.content)).toEqual([text("two")]);
  });
});

describe("a round whose version is gone", () => {
  test("is never drawn as if it had text, and no press on it goes through", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    await w.t.run(async (ctx) => { for (const v of await ctx.db.query("plan_versions").collect()) await ctx.db.delete(v._id); });
    expect(await w.asAda.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
    const page = await w.asAda.query(api.plans.webGet, { id: one.plan_id });
    expect(page.doc_round_hash).toBeUndefined();
    expect(page.doc_content).not.toBe(text("one") + "x");
    expect(await w.check(text("one"))).toMatchObject({ state: "new" });
    expect(await w.answer(w.asAda, one.id, "approve", one.hash)).toMatchObject({ refused: "stale" });
    expect((await w.rows("plan_notes"))[0].sent_at).toBeUndefined();
    expect((await w.rows("plan_rounds"))).toHaveLength(1);
  });

  test("deleting the plan's doc takes its versions and leaves the round, which then draws no text", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const docId = (await w.rows("docs"))[0]._id;
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: docId });
    expect(await versions(w)).toHaveLength(0);
    expect(await w.rows("plan_rounds")).toHaveLength(1);
    expect(await w.asAda.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
  });

  test("a round never deletes a version row, and the session's deletion takes the rounds and the versions it sent together", async () => {
    const w = await world();
    await w.ask(text("one"));
    await w.ask(text("two"));
    await w.t.run(async (ctx) => { for (const r of await ctx.db.query("plan_rounds").collect()) await ctx.db.delete(r._id); });
    expect(await versions(w)).toHaveLength(2);
    await w.ask(text("three"));
    await w.t.mutation(internal.sessionDelete.purgeConversationRows, { conversation_id: String(w.ids.conv) });
    expect(await w.rows("plan_rounds")).toHaveLength(0);
    expect(await versions(w)).toHaveLength(0);
  });
});

describe("the answer checks the hash of the round's version", () => {
  test("a card whose own hash is not its version's is refused even when the screen names that hash", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { plan_review: { plan_id: one.plan_id, round: 1, hash: "not-the-version" } } as any));
    expect(await w.answer(w.asAda, one.id, "approve", "not-the-version")).toMatchObject({ refused: "stale" });
    expect(await w.answer(w.asAda, one.id, "approve", one.hash)).toMatchObject({ refused: "stale" });
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    expect(await w.answer(w.asAda, one.id, "changes", null)).toMatchObject({ refused: "stale" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });
});

describe("a round points only at a version of its own plan", () => {
  test("a version row that belongs to another plan is no text of this round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => { const v = (await ctx.db.query("plan_versions").collect())[0]; await ctx.db.patch(v._id, { plan_id: undefined } as any); });
    expect(await w.asAda.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
  });
});

describe("who reads a round's text: the session's readers who also read the plan", () => {
  const read = (w: World, as: typeof w.asAda, planId: any) => as.query(api.reviewNotes.planRoundOf, { plan_id: planId, round: 1 });

  test("a teammate with content access reads it, and so does the owner", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    expect(await read(w, w.asBea, one.plan_id)).toMatchObject({ text: text("one"), hash: one.hash });
    expect(await read(w, w.asAda, one.plan_id)).toMatchObject({ text: text("one") });
    expect((await w.asBea.query(api.docs.planVersions, { plan_id: one.plan_id })).map((v: any) => v.content)).toEqual([text("one")]);
  });

  test("a teammate with the summary only reads no round text, and the page draws the doc's copy", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { team_visibility: "summary", is_private: true } as any));
    expect(await read(w, w.asBea, one.plan_id)).toBeNull();
    expect(await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).toBeNull();
    expect((await w.asBea.query(api.plans.webGet, { id: one.plan_id }))?.doc_round_hash).toBeUndefined();
  });

  test("where the plan hides from a session reader the stricter rule wins: no round text through the round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.plan_id, { workspace: `user:${w.ids.ada}` } as any));
    expect(await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).not.toBeNull();
    expect(await read(w, w.asBea, one.plan_id)).toBeNull();
    expect(await read(w, w.asAda, one.plan_id)).not.toBeNull();
  });

  // What the web's Changes view relies on to drop a cached round when only the plan is hidden: the plan's own row answers
  // null (and the round text answers null) while the review state still answers, so the web must read the plan's null.
  test("a plan hidden from a session reader answers null on its own row and its rounds, while the review state still answers", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(one.plan_id, { workspace: `user:${w.ids.ada}` } as any));
    expect(await w.asBea.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).not.toBeNull();
    expect(await w.asBea.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).toBeNull();
    expect(await w.asBea.query(api.plans.webGet, { id: one.plan_id })).toBeNull();
    // The owner is unaffected.
    expect(await w.asAda.query(api.plans.webGet, { id: one.plan_id })).not.toBeNull();
  });

  test("an earlier round still reads its own words after later rounds replaced the doc, and a round that does not exist reads null", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.ask(text("two"));
    await w.ask(text("three"));
    const at = (round: number) => w.asBea.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round });
    expect(await at(1)).toMatchObject({ round: 1, text: text("one"), hash: one.hash });
    expect(await at(2)).toMatchObject({ round: 2, text: text("two") });
    expect(await at(3)).toMatchObject({ round: 3, text: text("three") });
    expect(await at(4)).toBeNull();
    expect(await at(0)).toBeNull();
  });

  test("a plan document limited to its owner is closed through its rounds and through the quotes of its notes", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "ada-1", "Say why")]);
    await w.answer(w.asAda, one.id, "changes");
    const notes = async (as: typeof w.asAda) => (await as.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id }))?.notes.map((n: any) => n.body);
    const drawn = async (as: typeof w.asAda) => (await as.query(api.plans.webGet, { id: one.plan_id })) as any;
    expect(await notes(w.asBea)).toEqual(["Say why"]);
    expect((await drawn(w.asBea)).doc_round_hash).toBe(one.hash);
    await w.asAda.mutation(api.docLimits.limit, { id: (await w.rows("docs"))[0]._id, confirm: true });
    // The plan and its session stay the team's: only the limit closes the text.
    expect(await drawn(w.asBea)).not.toBeNull();
    expect(await read(w, w.asBea, one.plan_id)).toBeNull();
    expect(await notes(w.asBea)).toEqual([]);
    expect((await drawn(w.asBea)).doc_round_hash).toBeUndefined();
    expect(JSON.stringify(await drawn(w.asBea))).not.toContain("Do one.");
    expect(await read(w, w.asAda, one.plan_id)).toMatchObject({ text: text("one") });
    expect(await notes(w.asAda)).toEqual(["Say why"]);
    expect((await drawn(w.asAda)).doc_round_hash).toBe(one.hash);
  });

  test("a plan pointed at a second document stays closed when the first one is limited: its older rounds are that one's text", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "ada-1", "Say why")]);
    await w.answer(w.asAda, one.id, "changes");
    const first = (await w.rows("docs"))[0];
    const second = await w.t.run(async (ctx) => {
      const { _id, _creationTime, plan_id, source_file, ...rest } = first;
      return await ctx.db.insert("docs", { ...rest, source_file: "exitplan/conv-1/", content: text("zero") } as any);
    });
    await w.t.mutation(api.plans.update, { api_token: TOKEN, short_id: one.plan, doc_id: String(second) } as any);
    await save(w, text("two"), { tool_use_id: "toolu_2", called_at: 2000 });
    // The second document's save joined the plan, so the latest round is its text and the first round the other one's.
    expect((await w.rounds()).map((r) => [r.round, r.text])).toEqual([[1, text("one")], [2, text("two")]]);
    expect(String((await w.rows("docs")).find((d) => String(d._id) === String(second)).plan_id)).toBe(String(one.plan_id));
    const round = (as: typeof w.asAda, n: number) => as.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: n });
    const notes = async (as: typeof w.asAda) => (await as.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id }))?.notes.map((n: any) => n.quote);
    expect([(await round(w.asBea, 1))?.text, await notes(w.asBea)]).toEqual([text("one"), ["Do one."]]);
    await w.asAda.mutation(api.docLimits.limit, { id: first._id, confirm: true });
    expect([await round(w.asBea, 1), await round(w.asBea, 2), await notes(w.asBea)]).toEqual([null, null, []]);
    expect([(await round(w.asAda, 1))?.text, (await round(w.asAda, 2))?.text, await notes(w.asAda)]).toEqual([text("one"), text("two"), ["Do one."]]);
  });

  test("a share link viewer and a stranger read nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { share_token: "share-token-1", is_private: true, team_visibility: undefined } as any));
    expect(await read(w, w.asCy, one.plan_id)).toBeNull();
    expect(await w.asCy.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).toBeNull();
    expect((await w.asCy.query(api.plans.webGet, { id: one.plan_id }))?.doc_round_hash).toBeUndefined();
    await expect(w.t.query(api.reviewNotes.planRoundOf, { plan_id: one.plan_id, round: 1 })).rejects.toBeDefined();
  });
});
