// What a press made offline says when it is sent after the card was settled some other way (lib/planReviewPress
// settlePlanPress): the words follow what the server says the card is now (its status), not one sentence for every case.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { describeDispatchFailure } from "../../lib/dispatchFailureText";
import { useInboxStore } from "../inboxStore";
import { owner, planWire, restoreRetryWaits, st } from "./fixtures/planWire";

setDefaultTimeout(60_000);
afterEach(() => { st()._clearDispatch(owner); restoreRetryWaits(); });

const said = () => (st().lastDispatchFailure ? describeDispatchFailure(st().lastDispatchFailure) : null);

/** Press offline with a note, let the server settle the card some other way, then send what the outbox holds. */
async function late(verdict: "approve" | "changes", meanwhile: (p: Awaited<ReturnType<typeof planWire>>) => Promise<unknown>) {
  const p = await planWire();
  await p.open("ada");
  useInboxStore.setState({ lastDispatchFailure: null });
  p.offline();
  await p.write("n1", "split this step");
  expect(await p.press(verdict)).toBeNull();
  await meanwhile(p);
  await p.pull();
  await p.online();
  return p;
}
const note = [{ client_id: "n1", round: 1, quote: "Do one.", body: "split this step", block_index: 1 }];
const settle = (status: string) => async (p: Awaited<ReturnType<typeof planWire>>) => { const c = await p.serverCard(); await p.w.t.run((ctx: any) => ctx.db.patch(c._id, { status })); };

describe("a press whose answer is already on record (its reply was lost)", () => {
  for (const verdict of ["approve", "changes"] as const) {
    test(`${verdict}: nothing is said, the answer stays painted, and the note that went with it is not given back`, async () => {
      const p = await late(verdict, async (p) => p.w.answer(p.w.asAda, (await p.serverCard())._id, verdict, undefined, note));
      expect(said()).toBeNull();
      expect(p.card()).toMatchObject({ status: "answered", answer_index: verdict === "approve" ? 0 : 1 });
      expect(p.batch()).toEqual([]);
      expect((await p.server()).sent).toHaveLength(1);
    });
  }

  test("one that did not carry the note says the present words, and gives the note back", async () => {
    const p = await late("approve", async (p) => p.w.answer(p.w.asAda, (await p.serverCard())._id, "approve"));
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 0 });
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    expect(said()).toContain("it was answered on another device first. Your notes are back on the plan");
  });
});

describe("a press on a card that is settled otherwise", () => {
  test("taken back by the agent: it says so, and the notes are back", async () => {
    const p = await late("changes", settle("withdrawn"));
    expect(said()).toContain("the agent took this review back. Your notes are back on the plan");
    expect(p.card().status).toBe("withdrawn");
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    expect((await p.server()).sent).toEqual([]);
  });

  test("dismissed by the person: it says so, and the notes are back", async () => {
    const p = await late("changes", settle("dismissed"));
    expect(said()).toContain("you dismissed this review. Your notes are back on the plan");
    expect(p.card().status).toBe("dismissed");
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
  });

  test("answered the other way: the present words", async () => {
    const p = await late("approve", async (p) => p.w.answer(p.w.asAda, (await p.serverCard())._id, "changes", undefined, [{ ...note[0], client_id: "m1" }]));
    expect(said()).toContain("it was answered on another device first");
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
  });
});
