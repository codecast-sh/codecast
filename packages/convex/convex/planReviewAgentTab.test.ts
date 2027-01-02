// A plan's answer pressed in a tab an agent drives is recorded as one (lib/answerRoute.ts), as an ordinary card's is, and is
// refused where an ordinary card refuses it. The route rides the press as its result, so one sent later still carries it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { AGENT_TAB_REFUSED } from "./lib/answerRoute";
import { text, world } from "./planReview.testkit";

setDefaultTimeout(60_000);

async function setup() {
  const w = await world();
  await w.ask(text("one"));
  const card = async () => (await w.rows("session_decisions")).find((d) => d.plan_review);
  const press = async (action: "approve" | "changes", over: { result?: unknown; notes?: any[] } = {}) => {
    const c = await card();
    return w.asAda.mutation(api.dispatch.dispatch, { action: "answerPlanReview", args: [String(c._id), action, c.plan_review.hash, over.notes ?? []], ...(over.result ? { result: over.result } : {}) } as any);
  };
  return { w, card, press };
}

describe("the route of a plan's answer", () => {
  test("a press from an agent's tab is recorded on the card, with the one message to the agent", async () => {
    const { w, card, press } = await setup();
    expect(await press("approve", { result: { agent: true } })).toMatchObject({ ok: true });
    expect((await card()).answered_by).toEqual({ kind: "user", id: String(w.ids.ada), agent_tab: true });
    expect(await w.sent()).toHaveLength(1);
  });

  test("a press from a person's own tab records no route", async () => {
    const { w, card, press } = await setup();
    expect(await press("approve")).toMatchObject({ ok: true });
    expect((await card()).answered_by).toEqual({ kind: "user", id: String(w.ids.ada) });
  });

  test("the mutation takes the route as well", async () => {
    const { w, card } = await setup();
    const c = await card();
    await w.asAda.mutation(api.reviewNotes.planReviewAnswer, { decision_id: String(c._id), action: "approve", hash: c.plan_review.hash, agent_tab: true });
    expect((await card()).answered_by).toMatchObject({ agent_tab: true });
  });

  test("a hosted assistant's plan is its owner's to answer in person: from an agent's tab it is refused, with no note written and nothing sent", async () => {
    const { w, card, press } = await setup();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, { agent_type: "codecast" }));
    const c = await card();
    const note = [{ client_id: "n1", round: 1, quote: "Do one.", body: "split this step", block_index: 1 }];
    expect(await press("changes", { result: { agent: true }, notes: note })).toEqual({ error: AGENT_TAB_REFUSED });
    expect((await card()).status).toBe("pending");
    expect(await w.rows("plan_notes")).toEqual([]);
    expect(await w.sent()).toEqual([]);
    // The same press from the owner's own tab goes through, so it is the route that was refused.
    expect(await press("changes", { notes: note })).toMatchObject({ ok: true });
    expect((await card())).toMatchObject({ _id: c._id, status: "answered" });
  });
});
