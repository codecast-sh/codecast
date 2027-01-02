// Every way to answer a plan review's card but its own: a message that answers it, the CLI's answer, the page's resolve and a
// painted patch. Each is refused in plain words, nothing reaches the agent and the card still waits; a dismissal stays open.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { PLAN_ANSWER_ONLY_FROM_PLAN, PLAN_CARD_NOT_EDITED } from "@codecast/shared/contracts/planReview";
import { formatDecisionAnswer } from "@codecast/shared/contracts/decisionAnswers";
import { TOKEN, text, world } from "./planReview.testkit";

setDefaultTimeout(60_000);

async function setup() {
  const w = await world();
  await w.ask(text("one"));
  const [card] = (await w.rows("session_decisions")).filter((d) => d.plan_review);
  const answerText = (id: unknown = card._id) => formatDecisionAnswer({ id: String(id), question: card.question, answer: "Approve" });
  let n = 0;
  const send = (as: typeof w.asAda, content: string, name: "sendMessage" | "queueMessage" = "sendMessage") =>
    as.mutation(api.dispatch.dispatch, { action: name, args: [String(w.ids.conv), content, ...(name === "sendMessage" ? [[], `c-${++n}`] : [`c-${++n}`])] } as any);
  const still = async () => ({ card: (await w.rows("session_decisions")).find((d) => d.plan_review), sent: await w.sent() });
  return { w, card, answerText, send, still };
}

describe("a message that answers a plan's card", () => {
  test("is refused when it is sent or queued, by the owner or a teammate, and tells the agent nothing", async () => {
    const { w, answerText, send, still } = await setup();
    for (const as of [w.asAda, w.asBea]) {
      for (const name of ["sendMessage", "queueMessage"] as const) {
        await expect(send(as, answerText(), name)).rejects.toThrow(PLAN_ANSWER_ONLY_FROM_PLAN);
      }
    }
    expect(await still()).toMatchObject({ card: { status: "pending" }, sent: [] });
  });

  test("is refused also with the details an older app adds, and an ordinary message in the same session still goes", async () => {
    const { w, answerText, send, still } = await setup();
    await expect(send(w.asAda, `${answerText()}\n\nThis confirms my earlier answer.`)).rejects.toThrow(PLAN_ANSWER_ONLY_FROM_PLAN);
    await send(w.asAda, "please also check the rollback");
    // A tag that names no decision, and one that names a decision of another session, are ordinary text.
    await send(w.asAda, formatDecisionAnswer({ id: "k17x00000000000000000000000000ab", question: "Which store?", answer: "Postgres" }));
    expect((await still()).sent).toHaveLength(2);
  });
});

describe("the other answer paths", () => {
  test("`cast decide answer` and the page's resolve are refused with the same words", async () => {
    const { w, card, still } = await setup();
    expect(await w.t.mutation(api.sessionDecisions.answer, { api_token: TOKEN, decision_id: String(card._id), answer_index: 0 } as any)).toMatchObject({ error: PLAN_ANSWER_ONLY_FROM_PLAN });
    await expect(w.asAda.mutation(api.sessionDecisions.resolve, { decision_id: card._id, status: "answered", answer_index: 0 })).rejects.toThrow(PLAN_ANSWER_ONLY_FROM_PLAN);
    expect(await still()).toMatchObject({ card: { status: "pending" }, sent: [] });
  });

  test("a painted answer in a dispatch patch is refused, and a painted dismissal is not", async () => {
    const { w, card, still } = await setup();
    const patch = (fields: Record<string, unknown>) => w.asAda.mutation(api.dispatch.dispatch, { action: "answerDecision", args: [String(card._id), { index: 0 }], patches: { session_decisions: { [String(card._id)]: fields } } } as any);
    await expect(patch({ status: "answered", answer_index: 0, resolved_at: Date.now() })).rejects.toThrow(PLAN_ANSWER_ONLY_FROM_PLAN);
    expect((await still()).card.status).toBe("pending");
    await patch({ status: "dismissed", resolved_at: Date.now() });
    expect((await still())).toMatchObject({ card: { status: "dismissed" }, sent: [] });
  });

  test("`cast decide edit` is refused with one sentence, and the card is as it was", async () => {
    const { w, card, still } = await setup();
    expect(await w.t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: String(card._id), question: "Ship it now?" } as any)).toEqual({ error: PLAN_CARD_NOT_EDITED });
    expect((await still()).card).toMatchObject({ status: "pending", question: card.question });
  });
});
