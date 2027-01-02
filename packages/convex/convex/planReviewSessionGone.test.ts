// What the plan's bar reads of the session a card asks in (`asker_gone`) is what the server answers by: a session that ended,
// was killed from the inbox, or is gone cannot take the answer, and one a person only closed (the queue calls it `asker_ended`)
// is alive and takes it, which wakes it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { planSessionGone } from "@codecast/shared/contracts/planReview";
import { text, world } from "./planReview.testkit";

setDefaultTimeout(60_000);

async function setup() {
  const w = await world();
  const asked = await w.ask(text("one"));
  const card = async () => (await w.rows("session_decisions")).find((d) => d.plan_review);
  const patchConv = (p: Record<string, unknown>) => w.t.run((ctx: any) => ctx.db.patch(w.ids.conv, p));
  const state = async () => (await w.asAda.query(api.reviewNotes.planReviewState, { plan_id: asked.plan_id })).decisions[0];
  const queue = async () => (await w.asAda.query(api.sessionDecisions.listForUser, {})).find((d: any) => d.plan_review);
  return { w, card, patchConv, state, queue };
}

const closed = () => { const at = Date.now(); return { inbox_dismissed_at: at, inbox_closed_at: at }; };

test("the rule: ended, killed or missing is gone, closed is not", () => {
  expect([null, undefined, { ended_at: 5 }, { inbox_killed_at: 5 }, {}, closed(), { ended_at: null, inbox_killed_at: null }].map(planSessionGone)).toEqual([true, true, true, true, false, false, false]);
});

describe("a card in a session a person only closed", () => {
  test("the queue calls it ended, the plan's own flag does not, from either feed, and the answer is taken and wakes the session", async () => {
    const { w, card, patchConv, state, queue } = await setup();
    await patchConv(closed());
    expect(await queue()).toMatchObject({ asker_ended: true, asker_gone: false });
    expect(await state()).toMatchObject({ asker_gone: false });
    const c = await card();
    expect(await w.answer(w.asAda, c._id, "approve")).toMatchObject({ ok: true });
    expect((await card()).status).toBe("answered");
    expect(await w.sent()).toHaveLength(1);
  });
});

describe("a card in a session that cannot take the answer", () => {
  for (const [name, fields] of [["ended", { ended_at: Date.now() }], ["killed", { inbox_killed_at: Date.now() }]] as const) {
    test(`${name}: both feeds say so, and the answer is refused as gone with nothing sent`, async () => {
      const { w, card, patchConv, state, queue } = await setup();
      expect(await state()).toMatchObject({ asker_gone: false });
      await patchConv(fields);
      expect(await state()).toMatchObject({ asker_gone: true });
      expect(await queue()).toMatchObject({ asker_gone: true });
      expect(await w.answer(w.asAda, (await card())._id, "approve")).toMatchObject({ refused: "gone" });
      expect((await card()).status).toBe("pending");
      expect(await w.sent()).toEqual([]);
    });
  }

  test("an answered card carries no flag: only an open card waits on its session", async () => {
    const { w, card, patchConv, state } = await setup();
    await w.answer(w.asAda, (await card())._id, "approve");
    await patchConv({ ended_at: Date.now() });
    expect((await state()).asker_gone).toBeUndefined();
  });
});
