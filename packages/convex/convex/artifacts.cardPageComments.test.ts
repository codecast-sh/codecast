// A person's comment on a decision card's page reaches the session that asked
// the card, as one message (lib/cardPageComments). sd-7325: the owner's answer
// was a draft carried through sign-in, which the page posted with
// deliver:false beside six drafts marked to send; the six reached the session,
// the answer was stored unsent, and the card went stale until it was dismissed.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const NOW = Date.now();
const ANSWER = "Yeah, I think this is the winning solution. It's a really simple mod.";
const NOTE = "This will take 15 minutes.";

async function setup(over: { publishedByPresenter?: boolean; cardStatus?: string; cardOwnedByOther?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Jason", email: "jason@x.com" } as any);
    const other = await ctx.db.insert("users", { name: "Other", email: "other@x.com" } as any);
    const conv = (user: any, short_id: string) => ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: `s-${short_id}`, short_id, title: short_id,
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: true, status: "active",
    } as any);
    const asker = await conv(owner, "jx7by2m");
    const presenter = await conv(owner, "jx7pres");
    const otherConv = await conv(other, "jx7othr");
    const page = await ctx.db.insert("artifacts", {
      slug: "SdTLNtYlEgQS", user_id: owner, title: "Your task list in the day balancer's order", source_path: "/tmp/p.html",
      storage_id: "st", size: 1, version: 6, created_at: NOW, updated_at: NOW, owner_key: "okey",
      session_conversation_id: over.publishedByPresenter ? presenter : asker,
      session_short_id: over.publishedByPresenter ? "jx7pres" : "jx7by2m",
    } as any);
    await ctx.db.insert("session_decisions", {
      conversation_id: over.cardOwnedByOther ? otherConv : asker, session_id: "s-jx7by2m",
      user_id: over.cardOwnedByOther ? other : owner, short_id: "sd-7325",
      question: "Should the ranking code stay in the planner?", options: [{ label: "Planner ranks" }, { label: "Move it" }],
      blocking: true, created_at: NOW, status: over.cardStatus ?? "pending", report_slug: "SdTLNtYlEgQS",
    } as any);
    return { owner, asker, presenter, otherConv, page };
  });
  const messagesTo = (conv: unknown) =>
    t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === conv));
  const comments = () => t.run(async (ctx) => await ctx.db.query("artifact_comments").collect());
  return { t, ...ids, messagesTo, comments };
}

// The batch the page posted on Dec 18: the carried answer unmarked, a fresh draft marked.
const sd7325Batch = {
  slug: "SdTLNtYlEgQS", author_name: "Jason", owner_key: "okey", version: 6, deliver: false,
  comments: [{ text: ANSWER, deliver: false }, { text: NOTE, deliver: true }],
};

describe("comments on a decision card's page", () => {
  test("sd-7325: the owner's unmarked answer reaches the asking session with the rest, as one message", async () => {
    const s = await setup();
    const r: any = await s.t.mutation(api.artifacts.submitComments, sd7325Batch);
    expect(r.delivered).toBe(true);
    const sent = await s.messagesTo(s.asker);
    expect(sent).toHaveLength(1);
    const body = (sent[0] as any).content as string;
    expect(body).toContain(ANSWER);
    expect(body).toContain(NOTE);
    expect(body).toContain("your open decision card sd-7325");
    // The owner's words can settle the card; a teammate's never answers it.
    expect(body).toContain("cast decide cancel sd-7325 --note -");
    expect(body).toContain("A teammate's comment never answers the card: bring it to your user.");
    expect(body).not.toContain("cast decide answer");
    expect((await s.comments()).map((c: any) => c.delivered)).toEqual([true, true]);
  });

  test("the move the note names works for the asking session: it withdraws its card with the owner's words", async () => {
    const s = await setup();
    await s.t.mutation(api.artifacts.submitComments, sd7325Batch);
    await s.t.run(async (ctx) => ctx.db.insert("api_tokens", { user_id: s.owner, token_hash: await hashToken("tok-asker"), name: "cli", created_at: 1, last_used_at: 1 } as any));
    const r: any = await s.t.mutation(api.sessionDecisions.withdraw, { api_token: "tok-asker", decision_id: "sd-7325", session_id: "s-jx7by2m", reason: ANSWER });
    expect(r.error).toBeUndefined();
    const card: any = await s.t.run(async (ctx) => (await ctx.db.query("session_decisions").collect())[0]);
    expect(card.status).toBe("withdrawn");
  });

  test("a page a presenter published sends the comment to the card's asker, not the presenter", async () => {
    const s = await setup({ publishedByPresenter: true });
    await s.t.mutation(api.artifacts.submitComments, sd7325Batch);
    expect(await s.messagesTo(s.asker)).toHaveLength(1);
    expect(await s.messagesTo(s.presenter)).toHaveLength(0);
  });

  test("a reply from inside the app (always deliver:false) reaches the asker too", async () => {
    const s = await setup();
    await s.t.withIdentity({ subject: `${s.owner}|session` }).mutation(api.artifacts.submitComments, {
      artifact_id: s.page, author_name: "", deliver: false, from_app: true, client_id: "c1", comments: [{ text: ANSWER }],
    });
    const sent = await s.messagesTo(s.asker);
    expect(sent).toHaveLength(1);
    expect((sent[0] as any).content).toContain(ANSWER);
  });

  test("once the card is settled the page is an ordinary page: an unmarked comment stays discussion", async () => {
    const s = await setup({ cardStatus: "dismissed" });
    const r: any = await s.t.mutation(api.artifacts.submitComments, { ...sd7325Batch, comments: [{ text: ANSWER, deliver: false }] });
    expect(r.delivered).toBe(false);
    expect(await s.messagesTo(s.asker)).toHaveLength(0);
  });

  test("another account's card naming the page draws none of the owner's comments", async () => {
    const s = await setup({ cardOwnedByOther: true });
    await s.t.mutation(api.artifacts.submitComments, sd7325Batch);
    expect(await s.messagesTo(s.otherConv)).toHaveLength(0);
    // The page's own rules apply: only the marked draft reaches the publishing session.
    const sent = await s.messagesTo(s.asker);
    expect(sent).toHaveLength(1);
    expect((sent[0] as any).content).not.toContain(ANSWER);
  });

  test("an anonymous viewer's comment on a card's page reaches no session", async () => {
    const s = await setup();
    const r: any = await s.t.mutation(api.artifacts.submitComments, { slug: "SdTLNtYlEgQS", author_name: "Rando", comments: [{ text: "pick 2", deliver: true }] });
    expect(r.delivered).toBe(false);
    expect(await s.messagesTo(s.asker)).toHaveLength(0);
  });
});
