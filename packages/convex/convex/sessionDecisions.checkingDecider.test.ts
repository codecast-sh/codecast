// ct-110968: a card with its readers (status `checking`) is hidden from, and unanswerable by, the person it asks.
// The decider had the session open and an answer ready; the card never reached them and the server refused their
// answer, so they approved by typing in chat nine minutes later. The person a card asks must be able to see it in
// their decisions queue and answer it while the readers still check it.
import { describe, expect, test } from "bun:test";
import { answerCore, askCore, listForUserCore } from "./sessionDecisions";
import { HOST, seed, twoOptions } from "./testDecisions";

async function checkingCard(check = true) {
  const out = seed();
  const asked = await askCore(out.ctx, { userId: HOST }, {
    session_id: "sess-plain",
    question: "Should the events agent switch from practice mode to live and send the 50 venue emails?",
    options: twoOptions,
    context_md: "The plan is approved and the emails are ready.",
    report_slug: "PageSlug01",
    check,
  });
  return { ...out, asked, row: () => out.tables.session_decisions.find((d: any) => d._id === asked.id) };
}

describe("a card still with its readers, for the person it asks", () => {
  const queueOf = async (ctx: any) => (await listForUserCore(ctx, HOST, Date.now())).map((d: any) => String(d._id));

  test("control: the same card without readers is in their queue and takes their answer", async () => {
    const { ctx, asked, row } = await checkingCard(false);
    expect(row().status).toBe("pending");
    expect(await queueOf(ctx)).toContain(String(asked.id));
    const r = await answerCore(ctx, { userId: HOST }, { decision_id: asked.short_id, answer_index: 0 });
    expect(r.error).toBeUndefined();
    expect(row().status).toBe("answered");
  });

  test("is in their decisions queue", async () => {
    const { ctx, asked, row } = await checkingCard();
    expect(row().status).toBe("checking");
    expect(await queueOf(ctx)).toContain(String(asked.id));
  });

  test("takes their answer", async () => {
    const { ctx, asked, row } = await checkingCard();
    expect(row().status).toBe("checking");
    const r = await answerCore(ctx, { userId: HOST }, { decision_id: asked.short_id, answer_index: 0 });
    expect(r.error).toBeUndefined();
    expect(row().status).toBe("answered");
    expect(row().answer_index).toBe(0);
  });
});
