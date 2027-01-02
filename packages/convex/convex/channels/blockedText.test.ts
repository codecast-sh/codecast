// A blocked session's text: once per ask until the person answers, carrying
// the ask rather than the whole pinned note.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { internal } from "../_generated/api";
import { performSetThreadState } from "../lib/threadStateWrite";
import { askCore, answerCore } from "../sessionDecisions";
import { readVerdictCore } from "../decisionReaders";
import { answeredThreadStateFields } from "@codecast/shared/contracts";
import { askRepeatsCard } from "@codecast/shared/contracts/askRepeatsCard";
import { clearCalls, drain, fakeLinq, json, pair, respondWith, sends, sentText, world } from "./linq.testkit";

setDefaultTimeout(120_000);
fakeLinq();

const note = (ask: string, progress: string) => `Changes as their own object.\nYou: ${ask}\n${progress}`;

async function blockedWorld() {
  const w = await world();
  await pair(w.t, w.ash);
  clearCalls();
  const pin = (text: string, status: "blocked" | "working" = "blocked") =>
    w.t.run(async (ctx: any) => void (await performSetThreadState(ctx, await ctx.db.get(w.work), text, status)));
  // Runs every alert still waiting, as its timer would.
  const flush = async () => {
    const queued = await w.t.run(async (ctx: any) => {
      const due = (await ctx.db.query("channel_messages").collect()).filter((r: any) => r.status === "queued");
      for (const r of due) await ctx.db.patch(r._id, { due_at: 1 });
      return due.map((r: any) => r._id);
    });
    for (const id of queued) await w.t.mutation(internal.channels.textRail.flush, { message_id: id });
    await drain(w.t);
  };
  const answer = () => w.t.run((ctx: any) => ctx.db.patch(w.work, answeredThreadStateFields()));
  const card = () =>
    w.t.run((ctx: any) => askCore(ctx, { userId: w.ash }, { session_id: "work-s", question: "Ship the billing fix now?", options: [{ label: "Ship it" }, { label: "Wait" }], context_md: "Why.", category: "approach" }));
  const answerCard = (id: string) => w.t.run(async (ctx: any) => void (await answerCore(ctx, { userId: w.ash }, { decision_id: id, answer_index: 0 })));
  const phoneSettings = (fields: object) => w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("phone_links").first())._id, fields));
  // A card its readers have: registered as `cast decide check` leaves it, each verdict as the reader gives it.
  const checkingCard = async () => {
    const d = await card();
    const readers = await w.t.run(async (ctx: any) => {
      const seats: any[] = [];
      for (const angle of ["cold", "record"]) seats.push({ angle, conversation_id: await ctx.db.insert("conversations", { user_id: w.ash, agent_type: "claude_code", session_id: `reader-${angle}`, started_at: 1, updated_at: 1, message_count: 0, status: "active", parent_conversation_id: w.work, is_subagent: true }) });
      for (const r of await ctx.db.query("decision_inbox").collect()) await ctx.db.delete(r._id);
      for (const r of await ctx.db.query("channel_messages").collect()) if (r.decision_id) await ctx.db.delete(r._id);
      await ctx.db.patch(d.id, { status: "checking", check_version: 1, readers: seats, checks: [] });
      return seats;
    });
    const verdict = (word: string) => w.t.run(async (ctx: any) => {
      for (const r of readers) {
        const res = await readVerdictCore(ctx, { userId: w.ash }, { decision_id: d.short_id, session_id: `reader-${r.angle}`, verdict: word, findings: "seen" });
        if (word === "pass") expect(res.error).toBeUndefined();
      }
    });
    return verdict;
  };
  // What Linq reports later about the card's text.
  const cardTextIs = (status: string) => w.t.run(async (ctx: any) => {
    for (const r of await ctx.db.query("channel_messages").collect()) if (r.kind === "decision") await ctx.db.patch(r._id, { status });
  });
  // The hour a text may be held is up.
  const hourPasses = () => w.t.run(async (ctx: any) => {
    for (const r of await ctx.db.query("channel_messages").collect()) if (r.status === "queued") await ctx.db.patch(r._id, { created_at: Date.now() - 61 * 60_000 });
  });
  return { pin, flush, answer, cardTextIs, hourPasses, checkingCard, card, answerCard, phoneSettings, texts: () => sends().map(sentText) };
}

describe("a blocked session's text", () => {
  test("carries the ask, and a new progress line under the same ask sends nothing", async () => {
    const { pin, flush, texts } = await blockedWorld();
    await pin(note("say go on the mockup", "Live on 1 of 4 targets."));
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: say go on the mockup"]);
    await pin(note("say go on the mockup", "Live on 4 of 4 targets."));
    await flush();
    await pin("Merging two pages.", "working");
    await pin(note("say go on the mockup", "All done otherwise."));
    await flush();
    expect(texts()).toHaveLength(1);
  });

  test("a different ask texts again", async () => {
    const { pin, flush, texts } = await blockedWorld();
    await pin(note("say go on the mockup", ""));
    await flush();
    await pin(note("pick a name", ""));
    await flush();
    expect(texts().at(-1)).toBe("Billing fix needs you: pick a name");
    expect(texts()).toHaveLength(2);
  });

  test("two asks pinned while the text is held send one text, with the latest", async () => {
    const { pin, flush, texts } = await blockedWorld();
    await pin(note("say go on the mockup", ""));
    await pin(note("pick a name", ""));
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: pick a name"]);
  });

  test("an ask that stopped waiting before its text went out still texts when it comes back", async () => {
    const { pin, flush, texts } = await blockedWorld();
    await pin(note("say go on the mockup", ""));
    await pin("Checking first.", "working");
    await flush();
    expect(texts()).toHaveLength(0);
    await pin(note("say go on the mockup", ""));
    await flush();
    expect(texts()).toHaveLength(1);
  });

  test("keeps a command that ends the ask", async () => {
    const { pin, flush, texts } = await blockedWorld();
    await pin(note("run `gh auth login`", ""));
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: run gh auth login"]);
  });

  test("an ask whose text failed to deliver is texted again at the next pin", async () => {
    const { pin, flush, texts } = await blockedWorld();
    respondWith((c) => (c.path.endsWith("/messages") ? json({ error: "refused" }, 400) : null));
    await pin(note("say go on the mockup", ""));
    await flush();
    respondWith(null);
    clearCalls();
    await pin(note("say go on the mockup", "Still waiting."));
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: say go on the mockup"]);
  });

  test("the same ask after the person answered is a new one", async () => {
    const { pin, flush, answer, texts } = await blockedWorld();
    await pin(note("sign in again", ""));
    await flush();
    await answer();
    await pin("Trying the login.", "working");
    await pin(note("sign in again", ""));
    await flush();
    expect(texts()).toHaveLength(2);
  });

  test("a session that posts a card and pins itself blocked on it texts once, as the card", async () => {
    const { pin, flush, card, answerCard, texts } = await blockedWorld();
    const d = await card();
    expect(d.error).toBeUndefined();
    await pin(note("ship the billing fix, yes or no", ""));
    await flush();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("1. Ship it\n2. Wait");
    await answerCard(d.short_id);
    await pin("Shipping.", "working");
    await pin(note("sign in to the host", ""));
    await flush();
    expect(texts().at(-1)).toBe("Billing fix needs you: sign in to the host");
  });

  test("a card its readers still have holds the blocked text, and passing sends the card alone", async () => {
    const { pin, flush, checkingCard, texts } = await blockedWorld();
    const verdict = await checkingCard();
    await pin(note("ship the billing fix, yes or no", ""));
    await flush();
    expect(texts()).toEqual([]);
    await verdict("pass");
    await flush();
    await flush();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("1. Ship it\n2. Wait");
  });

  test("a card its readers refuse texts nobody, so the blocked text goes", async () => {
    const { pin, flush, checkingCard, texts } = await blockedWorld();
    const verdict = await checkingCard();
    await pin(note("ship the billing fix, yes or no", ""));
    await flush();
    await verdict("revise");
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: ship the billing fix, yes or no"]);
  });

  test("an ask the open card does not cover texts at once, whether the card was sent or is with its readers", async () => {
    for (const reading of [false, true]) {
      const { pin, flush, card, checkingCard, texts } = await blockedWorld();
      await (reading ? checkingCard() : card());
      await flush();
      clearCalls();
      await pin(note("sign in to the host", ""));
      await flush();
      expect(texts()).toEqual(["Billing fix needs you: sign in to the host"]);
      clearCalls();
    }
  });

  test("the blocked text waits for the card's to arrive, and goes when that one fails", async () => {
    const { pin, flush, card, cardTextIs, texts } = await blockedWorld();
    await card();
    await pin(note("ship the billing fix, yes or no", ""));
    await flush();
    expect(texts()).toHaveLength(1);
    await cardTextIs("failed");
    await flush();
    expect(texts().at(-1)).toBe("Billing fix needs you: ship the billing fix, yes or no");
  });

  test("a card text that arrived, or was sent and never reported failed within the hour, ends the blocked one", async () => {
    for (const arrived of [true, false]) {
      const { pin, flush, card, cardTextIs, hourPasses, texts } = await blockedWorld();
      await card();
      await pin(note("ship the billing fix, yes or no", ""));
      await flush();
      await (arrived ? cardTextIs("delivered") : hourPasses());
      await flush();
      await cardTextIs("failed");
      await flush();
      expect(texts()).toHaveLength(1);
      clearCalls();
    }
  });

  test("with card texts switched off, the blocked text still goes", async () => {
    const { pin, flush, card, phoneSettings, texts } = await blockedWorld();
    await phoneSettings({ text_decisions: false });
    expect((await card()).error).toBeUndefined();
    await pin(note("ship the billing fix, yes or no", ""));
    await flush();
    expect(texts()).toEqual(["Billing fix needs you: ship the billing fix, yes or no"]);
  });
});

describe("whether an ask repeats its card", () => {
  const card = { question: "Pay $5 more this month for the currency table?", options: [{ label: "Yes" }, { label: "No" }] } as any;
  const same = ["pay $5 more this month for the currency table? I recommend yes; the release waits on it (card in your queue)", "approve $5 more this month for the currency table? Yes (my pick) or no"];
  const more = ["sign in to the host", "pay $5 more this month for the currency table? Also sign in to the host", "pay $5 more for the currency table and sign in to the host", "pay for the currency table? I recommend signing in to the host first", "pay for the currency table? Sign in to the host, the release waits on it", "answer the card"];
  test("the same question with the agent's pick is the same ask; anything more is not", () => {
    for (const ask of same) expect([ask, askRepeatsCard(ask, card)]).toEqual([ask, true]);
    for (const ask of more) expect([ask, askRepeatsCard(ask, card)]).toEqual([ask, false]);
  });
});
