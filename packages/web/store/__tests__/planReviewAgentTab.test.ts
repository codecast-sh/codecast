// A press on a plan's card made in a tab an agent drives, the whole way (fixtures/planWire): it goes to the server with the
// route it was made on (convex lib/answerRoute.ts) and is painted with it. A press that waits in the outbox keeps the fact of the
// moment it was made, not of the moment it is sent.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { AGENT_TAB_KEY } from "../../lib/desktopHandoff";
import { owner, planWire, restoreRetryWaits, st } from "./fixtures/planWire";

setDefaultTimeout(60_000);
let driven = false;
const before = (globalThis as any).sessionStorage;
beforeAll(() => { (globalThis as any).sessionStorage = { getItem: (k: string) => (k === AGENT_TAB_KEY && driven ? "1" : null), setItem() {}, removeItem() {} }; });
afterAll(() => { (globalThis as any).sessionStorage = before; });
beforeEach(() => { driven = false; });
afterEach(() => { st()._clearDispatch(owner); restoreRetryWaits(); });
const answerCalls = (p: Awaited<ReturnType<typeof planWire>>) => p.calls.filter((c) => c.action === "answerPlanReview");

describe("a press from an agent's tab", () => {
  test("sends the route as its result, is recorded on the server's card, and is painted with it at once", async () => {
    driven = true;
    const p = await planWire();
    await p.open("ada");
    p.offline();
    expect(await p.press("approve")).toBeNull();
    expect(p.card()).toMatchObject({ status: "answered", answered_by: { kind: "user", agent_tab: true } });
    await p.online();
    expect(answerCalls(p).map((c) => c.outcome)).toContain("landed");
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0, answered_by: { kind: "user", agent_tab: true } });
    expect(s.sent).toHaveLength(1);
    await p.pull();
    expect(p.card()).toMatchObject({ status: "answered", answered_by: { agent_tab: true } });
  });

  test("a press made in a person's tab carries none", async () => {
    const p = await planWire();
    await p.open("ada");
    expect(await p.press("approve")).toBeNull();
    expect(p.card().answered_by).toBeUndefined();
    expect((await p.server()).card.answered_by.agent_tab).toBeUndefined();
  });

  test("keeps the fact of the moment it was made when it is sent later from another tab", async () => {
    driven = true;
    const p = await planWire();
    await p.open("ada");
    p.offline();
    expect(await p.press("approve")).toBeNull();
    driven = false;
    await p.online();
    expect((await p.server()).card.answered_by.agent_tab).toBe(true);
  });

  test("and a press made in a person's tab is not made one by the tab being driven when it is sent", async () => {
    const p = await planWire();
    await p.open("ada");
    p.offline();
    expect(await p.press("approve")).toBeNull();
    driven = true;
    await p.online();
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered" });
    expect(s.card.answered_by.agent_tab).toBeUndefined();
  });

  test("is refused where an ordinary card refuses it: the card is taken back unpainted, with no note sent and none lost", async () => {
    driven = true;
    const p = await planWire();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.w.ids.conv, { agent_type: "codecast" }));
    await p.open("ada");
    await p.write("n1", "split this step");
    expect(await p.press("changes")).toEqual({ kind: "failed" });
    expect(p.card().status).toBe("pending");
    expect(p.card().answered_by).toBeUndefined();
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
  });
});
