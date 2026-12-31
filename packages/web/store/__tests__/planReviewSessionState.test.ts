// What the plan's bar says of the session a card asks in, the whole way (fixtures/planWire): a session a person only closed
// takes the answer, as the server does, and one that ended or was killed says so and takes none.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { planReviewOf } from "../../lib/planReview";
import { owner, planWire, restoreRetryWaits, st } from "./fixtures/planWire";

setDefaultTimeout(60_000);
afterEach(() => { st()._clearDispatch(owner); restoreRetryWaits(); });

const standing = (planId: string) => planReviewOf(Object.values(st().sessionDecisions) as any, planId)?.standing;

describe("the session of an open card", () => {
  test("a session a person closed is alive: the bar waits for the person, and Approve is taken and sent to it", async () => {
    const p = await planWire();
    const at = Date.now();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.w.ids.conv, { inbox_dismissed_at: at, inbox_closed_at: at }));
    await p.open("ada");
    // The queue's feed calls the card ended (it left the queue) and the plan's own feed says the session is alive: the bar goes by the second.
    await p.pullQueue();
    expect(p.card()).toMatchObject({ asker_ended: true, asker_gone: false });
    await p.pull();
    expect(standing(p.planId)).toBe("waiting");
    expect(await p.press("approve")).toBeNull();
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0 });
    expect(s.sent).toHaveLength(1);
    expect(standing(p.planId)).toBe("approved");
  });

  for (const [name, fields] of [["ended", { ended_at: Date.now() }], ["killed from the inbox", { inbox_killed_at: Date.now() }]] as const) {
    test(`a session that ${name === "ended" ? "ended" : "was killed"} says so, and a press on it is turned away: nothing is answered or sent`, async () => {
      const p = await planWire();
      await p.w.t.run((ctx: any) => ctx.db.patch(p.w.ids.conv, fields));
      await p.open("ada");
      expect(standing(p.planId)).toBe("ended");
      expect(await p.press("approve")).toEqual({ kind: "gone" });
      const s = await p.server();
      expect(s.card.status).toBe("pending");
      expect(s.sent).toEqual([]);
    });
  }

  test("a session that ends while the window shows the card waiting is told so by the server's refusal", async () => {
    const p = await planWire();
    await p.open("ada");
    expect(standing(p.planId)).toBe("waiting");
    await p.w.t.run((ctx: any) => ctx.db.patch(p.w.ids.conv, { ended_at: Date.now() }));
    expect(await p.press("approve")).toEqual({ kind: "gone" });
    await p.pull();
    expect(standing(p.planId)).toBe("ended");
  });
});
