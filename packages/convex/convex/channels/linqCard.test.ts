import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "../schema";
import { allModules } from "../testModules.testkit";
import { internal } from "../_generated/api";

async function pairedPhone() {
  const t = convexTest(schema, allModules);
  await t.mutation(internal.channels.linqInbound.setLine, { phone_number: "+14155550000" });
  const link = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Ash" });
    return ctx.db.insert("phone_links", {
      user_id, handle: "+14155550101", linq_chat_id: "chat", verified_at: 1, created_at: 1, updated_at: 1,
    });
  });
  return { t, link };
}

test("a failed card leaves pairing sent, retries on the next text and stops after success", async () => {
  const { t, link } = await pairedPhone();
  const deliver = async (kind: "pairing" | "text" | "compliance") => {
    const message_id = await t.run((ctx) => ctx.db.insert("channel_messages", {
      phone_link_id: link, direction: "outbound", kind, body: "Hello", status: "sending", created_at: 1, updated_at: 1,
    }));
    await t.action(internal.channels.linq.deliver, { message_id });
    expect(await t.run((ctx) => ctx.db.get(message_id))).toMatchObject({ status: "sent" });
  };
  const original = globalThis.fetch;
  const key = process.env.LINQ_API_KEY;
  let texts = 0;
  let shares = 0;
  try {
    process.env.LINQ_API_KEY = "test";
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/chat/messages")) return Response.json({ message: { id: String(++texts), service: texts === 3 ? "SMS" : "iMessage" } });
      expect(String(url)).toEndWith("/chat/share_contact_card");
      return new Response(null, { status: ++shares === 1 ? 503 : 204 });
    }) as typeof fetch;
    const receipt = () => t.run(async (ctx) => (await ctx.db.get(link))?.contact_card_shared_on);
    await deliver("pairing");
    expect(shares).toBe(1);
    expect(await receipt()).toBeNull();
    await deliver("compliance");
    expect(shares).toBe(1);
    await deliver("text");
    expect(shares).toBe(1);
    await deliver("text");
    expect(await receipt()).toBe(new Date().toISOString().slice(0, 10));
    await deliver("text");
    expect(shares).toBe(2);
    expect(texts).toBe(5);
  } finally {
    globalThis.fetch = original;
    if (key === undefined) delete process.env.LINQ_API_KEY;
    else process.env.LINQ_API_KEY = key;
  }
}, 120_000);

test("only one delivery claims the chat and an old result cannot mark a replacement chat", async () => {
  const { t, link: link_id } = await pairedPhone();
  const card = { link_id, day: "2026-12-29", chat_id: "chat" };
  const claim = internal.channels.linq.claimCardShare;
  const started = await t.mutation(claim, card);
  expect(started).toBeNumber();
  expect(await t.mutation(claim, card)).toBeNull();
  await t.run((ctx) => ctx.db.patch(link_id, { linq_chat_id: "new" }));
  expect(await t.mutation(claim, card)).toBeNull();
  expect(await t.mutation(claim, { ...card, chat_id: "new" })).toBeNumber();
  await t.mutation(internal.channels.linq.finishCardShare, { ...card, started_at: started!, shared: true });
  const link = await t.run((ctx) => ctx.db.get(link_id));
  expect(link?.contact_card_shared_on).toBeUndefined();
  expect(link?.contact_card_chat_id).toBe("new");
}, 120_000);
