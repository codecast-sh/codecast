// A proposal that quotes a charter, once that charter is limited to its owner.
// Whether its reader may open the charter is asked as the proposal is read, so
// one posted before the limit closes too, and nothing stored changes.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { CLOSED_PROPOSAL_TEXT, CLOSED_PROPOSAL_TITLE } from "@codecast/shared/contracts/closedProposal";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const NEW = "tandem";
const says = (value: unknown) => new RegExp(`${SECRET}|${NEW}`).test(JSON.stringify(value ?? null));
const edit = { change: { kind: "charter_edit", handle: "harbor", edits: [{ op: "replace", before: `keeps the ${SECRET} afloat`, after: `keeps the ${NEW} afloat` }, { op: "add", line: `Asks before the ${NEW} sails.` }] }, rationale: `The ${SECRET} is sold, a ${NEW} came`, evidence: [{ label: `${SECRET} sale` }], expected_effect: `More ${NEW}`, risk: `Less ${SECRET}` };
const goal = { change: { kind: "project_meta", project: "Pier", goal: "Open the pier by May" }, rationale: "The pier has no goal", evidence: [{ label: "The crew's call" }] };
const post = (w: World, changes: unknown[], over: Record<string, unknown> = {}): Promise<any> => w.t.mutation(api.orgProposals.create, {
  api_token: w.token("owner"), team_id: w.ids.team, title: `From ${SECRET} to ${NEW}`, summary_md: `The ${SECRET} goes.`, mode: "review", from_session: "sess-harbor", changes, ...over,
} as any);
const read = (w: World, who: Who, id = "op-1"): Promise<any> => w.as(who).query(api.orgProposals.get, { proposal: id });
const list = async (w: World, who: Who): Promise<any[]> => ((await w.as(who).query(api.orgProposals.list, { team_id: w.ids.team, open_changes: true })) as any).proposals;
const log = async (w: World, who: Who): Promise<any> => {
  const out: any = await w.as(who).query(api.orgChanges.list, { team_id: w.ids.team });
  return [out, ...(await Promise.all(out.entries.map((e: any) => w.as(who).query(api.orgChanges.get, { batch: e.batch }))))];
};
const stored = (w: World) => w.t.run(async (ctx) => ({ p: await ctx.db.query("org_proposals").collect(), c: await ctx.db.query("org_proposal_changes").collect() }));

describe("a proposal from before its charter was limited", () => {
  test("shows a member and the team admin neither the passages nor the new text, and its owner everything", async () => {
    const w = await world();
    const { short_id } = await post(w, [edit]);
    expect(says(await read(w, "member"))).toBe(true);
    const before = await stored(w);
    await w.limit("owner", w.ids.charter);
    for (const who of ["member", "admin"] as const) {
      const p = await read(w, who);
      expect(says(p)).toBe(false);
      expect(p).toMatchObject({ short_id, title: CLOSED_PROPOSAL_TITLE, summary_md: CLOSED_PROPOSAL_TEXT, closed: [1], status: "open" });
      expect(p.changes[0]).toMatchObject({ seq: 1, status: "proposed", rationale: CLOSED_PROPOSAL_TEXT, evidence: [], change: { kind: "charter_edit", handle: "harbor", edits: [{ op: "replace", before: CLOSED_PROPOSAL_TEXT, after: CLOSED_PROPOSAL_TEXT }, { op: "add", line: CLOSED_PROPOSAL_TEXT }] } });
      expect(says(await list(w, who))).toBe(false);
      expect((await list(w, who))[0].closed).toEqual([1]);
      for (const [path, body] of [["/cli/org/proposal", { proposal: short_id }], ["/cli/org/proposals", { team_id: w.ids.team }]] as const) expect(says((await w.post(who, path, body)).body)).toBe(false);
    }
    expect(says(await read(w, "owner"))).toBe(true);
    expect((await read(w, "owner")).closed).toEqual([]);
    expect(await stored(w)).toEqual(before);
    await w.limit("owner", w.ids.charter, { off: true });
    expect(says(await read(w, "member"))).toBe(true);
  });

  test("keeps its other parts, and only their sentences that quote the charter go", async () => {
    const w = await world();
    const quoting = { ...goal, change: { ...goal.change, project: "Dock" }, rationale: `The charter says it keeps the ${NEW} afloat` };
    await post(w, [edit, goal, quoting], { title: "The crew in May", summary_md: "Two goals and a charter.", asks: [
      { title: `Trade the ${SECRET}`, why: `A ${NEW} is cheaper`, effect: "One charter reads differently", seqs: [1] }, { title: "Set the goals", why: "They have none", effect: "Two goals", seqs: [2, 3] },
    ] });
    const whole = await read(w, "member");
    await w.limit("owner", w.ids.charter);
    const p = await read(w, "member");
    expect(says(p)).toBe(false);
    expect(p).toMatchObject({ title: "The crew in May", summary_md: "Two goals and a charter.", closed: [1] });
    expect(p.changes[1]).toEqual(whole.changes[1]);
    expect(p.changes[2]).toEqual({ ...whole.changes[2], rationale: CLOSED_PROPOSAL_TEXT });
    expect(p.asks).toEqual([{ title: CLOSED_PROPOSAL_TITLE, why: CLOSED_PROPOSAL_TEXT, effect: CLOSED_PROPOSAL_TEXT, seqs: [1] }, whole.asks[1]]);
  });

  test("is untouched when it is about something else", async () => {
    const w = await world();
    await post(w, [goal], { title: "The pier", summary_md: "A goal." });
    const whole = await read(w, "member");
    await w.limit("owner", w.ids.charter);
    expect(await read(w, "member")).toEqual(whole);
  });

  test("closes what a revise replaced and its journal, a rename of the role and the answers on it", async () => {
    const w = await world();
    await post(w, [edit]);
    await w.t.mutation(api.orgProposals.revise, { api_token: w.token("owner"), proposal: "op-1", from_session: "sess-harbor", ops: [{ op: "amend", seq: 1, edits: { edits: [{ op: "add", line: `One ${NEW} only.` }] }, note: `Kept the ${SECRET}` }, { op: "answer", seq: 1, text: `The ${NEW} is red` }] } as any);
    await w.as("owner").mutation(api.orgProposals.reply, { proposal: "op-1", items: [{ verdict: "note", seqs: [1], text: `Which ${NEW}?` }, { verdict: "note", seqs: [], text: `Fine with the ${SECRET}` }], seen: { revised_at: (await read(w, "owner")).changes[0].revision.at } } as any);
    await w.limit("owner", w.ids.charter);
    await w.patch(w.ids.role, { handle: "quay", previous_handles: ["harbor"] });
    expect(says(await read(w, "owner"))).toBe(true);
    const p = await read(w, "member");
    expect(says([p, await list(w, "member")])).toBe(false);
    expect(p.revisions).toHaveLength(1);
    expect(p.changes[0].revision).toMatchObject({ kind: "amended", note: CLOSED_PROPOSAL_TEXT });
  });

  test("that made the role shows the member no first draft of its charter", async () => {
    const w = await world();
    await post(w, [{ change: { kind: "role", name: "Harbor", handle: "harbor", charter: `Keeps the ${SECRET} afloat.` }, rationale: `Someone must watch the ${SECRET}`, evidence: [] }]);
    // Not decided yet: the role it asks for has no charter of its own.
    await w.limit("owner", w.ids.charter);
    expect(says(await read(w, "member"))).toBe(true);
    await w.t.run(async (ctx) => { for (const c of await ctx.db.query("org_proposal_changes").collect()) await ctx.db.patch(c._id, { status: "applied", applied_note: `made with the ${SECRET}` }); });
    expect(says(await read(w, "member"))).toBe(false);
    expect((await read(w, "member")).changes[0]).toMatchObject({ status: "applied", change: { kind: "role", name: "Harbor", charter: CLOSED_PROPOSAL_TEXT } });
    expect(says(await read(w, "owner"))).toBe(true);
    await w.patch(w.ids.role, { status: "retired" });
    expect(says(await read(w, "member"))).toBe(false);
  });
});

describe("deciding a proposal one can't read", () => {
  const admin = (w: World, name: "decide" | "acceptAll" | "decideAsk" | "reply", args: Record<string, unknown>): Promise<any> => w.as("admin").mutation((api.orgProposals as any)[name], args);

  test("an accept is refused and marks nothing, a skip goes through without its words", async () => {
    const w = await world();
    await post(w, [edit]);
    await w.limit("owner", w.ids.charter);
    const refusals = [["decide", { change_id: "op-1#1", verdict: "accept" }], ["decideAsk", { proposal: "op-1", ask: 0, verdict: "accept" }], ["reply", { proposal: "op-1", items: [{ verdict: "approve", seqs: [1] }] }]] as const;
    for (const [name, args] of refusals) {
      const err: Error = await admin(w, name, args).then(() => { throw new Error("went through"); }, (e) => e);
      expect(err.message).toContain("op-1#1 changes a charter limited to its owner: only someone who can open the charter can accept it");
      expect(says(err.message)).toBe(false);
    }
    expect(await admin(w, "acceptAll", { proposal: "op-1" })).toMatchObject({ applied: 0, failed: 0, resolved: false });
    expect((await stored(w)).c[0].status).toBe("proposed");
    const out = await admin(w, "decide", { change_id: "op-1#1", verdict: "skip" });
    expect(out.status).toBe("skipped");
    expect(says(out)).toBe(false);
  });

  test("accept all takes the other parts and leaves that one for who can open the charter", async () => {
    const w = await world();
    await post(w, [edit, goal], { title: "The crew in May", summary_md: "A goal and a charter." });
    await w.limit("owner", w.ids.charter);
    expect(await admin(w, "acceptAll", { proposal: "op-1" })).toMatchObject({ applied: 1, failed: 0, resolved: false });
    await w.as("owner").mutation(api.orgProposals.decide, { change_id: "op-1#1", verdict: "accept" } as any);
    expect((await stored(w)).c.map((c: any) => c.status)).toEqual(["applied", "applied"]);
    expect(says((await w.get(w.ids.charter)).content)).toBe(true);
    expect(says(await read(w, "member"))).toBe(false);
  });

  test("words on it reach the author's session without its text", async () => {
    const w = await world();
    await post(w, [edit]);
    await w.limit("owner", w.ids.charter);
    await w.as("owner").mutation(api.orgProposals.say, { proposal: "op-1", change: 1, body: "Is this right?" } as any);
    await w.as("owner").mutation(api.orgProposals.say, { proposal: "op-1", ask: 0, body: "And this?" } as any);
    await w.as("owner").mutation(api.orgProposals.reply, { proposal: "op-1", items: [{ verdict: "note", seqs: [1], text: "Shorter" }], say: { body: "Thanks" } } as any);
    const sent = await w.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).map((m) => m.content));
    expect(sent.filter((m) => m.includes("op-1"))).toHaveLength(3);
    expect(says(sent)).toBe(false);
  });
});

test("the org log names the proposal an entry came from without its words", async () => {
  const w = await world();
  await post(w, [edit]);
  await w.as("owner").mutation(api.orgProposals.decideAsk, { proposal: "op-1", ask: 0, verdict: "accept" } as any);
  expect(says(await log(w, "member"))).toBe(true);
  await w.limit("owner", w.ids.charter);
  expect(says(await log(w, "member"))).toBe(false);
  expect((await log(w, "member"))[0].entries[0].actor.proposal).toMatchObject({ short_id: "op-1", title: CLOSED_PROPOSAL_TITLE });
  expect(says(await log(w, "owner"))).toBe(true);
});

test("where a role came from names its proposal without its words once its charter is limited", async () => {
  const w = await world();
  await post(w, [{ change: { kind: "role", name: "Quay", handle: "quay", charter: `Keeps the ${SECRET} afloat.` }, rationale: "Nobody does", evidence: [] }]);
  await w.as("owner").mutation(api.orgProposals.decide, { change_id: "op-1#1", verdict: "accept" } as any);
  const role: any = await w.t.run(async (ctx) => (await ctx.db.query("org_roles").collect()).find((r) => r.handle === "quay"));
  const origin = (who: Who) => w.as(who).query(api.orgChanges.origin, { subject: String(role._id) });
  expect(says(await origin("member"))).toBe(true);
  await w.limit("owner", role.charter_doc_id);
  expect((await origin("member"))?.proposal).toEqual({ short_id: "op-1", title: CLOSED_PROPOSAL_TITLE });
  expect(says(await origin("owner"))).toBe(true);
});

test("its author revises the rest without being handed the closed part", async () => {
  const w = await world({ sessionRunsAs: "member" });
  await post(w, [edit, goal], { api_token: w.token("member"), title: "The crew in May", summary_md: "A goal and a charter." });
  await w.limit("owner", w.ids.charter, { confirm: true });
  const revise = (ops: unknown[]): Promise<any> => w.t.mutation(api.orgProposals.revise, { api_token: w.token("member"), proposal: "op-1", from_session: "sess-harbor", ops } as any);
  const out = await revise([{ op: "amend", seq: 2, edits: { goal: "Open the pier by June" } }]);
  expect(says(out)).toBe(false);
  expect(out.changes[1].change.goal).toBe("Open the pier by June");
  await expect(revise([{ op: "amend", seq: 1, edits: { edits: [{ op: "add", line: "Shorter" }] } }])).rejects.toThrow(/limited to its owner/);
  const taken = await revise([{ op: "remove", seq: 1 }]);
  expect(taken.changes[0].status).toBe("removed");
  expect(says(taken)).toBe(false);
});

test("its author is told the closed part is already decided without its words", async () => {
  const w = await world({ sessionRunsAs: "member" });
  await post(w, [edit, goal], { api_token: w.token("member"), title: "The crew in May", summary_md: "A goal and a charter." });
  const refusal = (op: Record<string, unknown>): Promise<string> => w.t.mutation(api.orgProposals.revise, { api_token: w.token("member"), proposal: "op-1", from_session: "sess-harbor", ops: [op] } as any).then(() => { throw new Error("went through"); }, (e: Error) => e.message);
  await w.as("admin").mutation(api.orgProposals.decide, { change_id: "op-1#1", verdict: "skip" } as any);
  const ops = [{ op: "remove", seq: 1 }, { op: "amend", seq: 1, edits: { edits: [{ op: "add", line: "Shorter" }] } }];
  for (const op of ops) expect(says(await refusal(op))).toBe(true);
  await w.limit("owner", w.ids.charter, { confirm: true });
  for (const op of ops) {
    const said = await refusal(op);
    expect(said).toContain("is already skipped; a revise never touches a change a person decided");
    expect(says(said)).toBe(false);
  }
});
