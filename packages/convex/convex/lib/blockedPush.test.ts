// A blocked session on the phone by push (lib/blockedPush): once per ask until
// the person answers, never beside a text or a card that says the same.
import { expect, setDefaultTimeout, test } from "bun:test";
import { performSetThreadState } from "./threadStateWrite";
import { performPushFlush } from "../pushRouter";
import { enqueuePendingMessage } from "../pendingMessages";
import { deliverSessionNotificationToParties } from "./sessionNotify";
import { askCore } from "../sessionDecisions";
import { fakeLinq, json, pair, respondWith, world } from "../channels/linq.testkit";

setDefaultTimeout(120_000);
fakeLinq();

const note = (ask: string, progress = "") => `Changes as their own object.\nYou: ${ask}\n${progress}`;

async function phone(opts: { texts?: boolean; prefs?: object } = {}) {
  respondWith((c) => (c.path.endsWith("/push/send") ? json({ data: { status: "ok" } }) : null));
  const w = await world();
  if (opts.texts !== undefined) {
    await pair(w.t, w.ash);
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("phone_links").first())._id, { text_blocked: opts.texts }));
  }
  const run = (fn: (ctx: any) => any) => w.t.run(fn);
  await run((ctx) => ctx.db.patch(w.ash, { push_token: "ExponentPushToken[x]", notifications_enabled: true, notification_preferences: { mention: true, permission_request: true, session_idle: true, ...opts.prefs } as any }));
  const table = (name: string) => run((ctx) => ctx.db.query(name).collect());
  return {
    run, ids: w,
    pin: (text: string, status: "blocked" | "working" = "blocked") =>
      run(async (ctx) => void (await performSetThreadState(ctx, await ctx.db.get(w.work), text, status))),
    flush: () => run(async (ctx) => {
      for (const r of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(r._id, { due_at: 1 });
      await performPushFlush(ctx, w.ash);
    }),
    card: () => run((ctx) => askCore(ctx, { userId: w.ash }, { session_id: "work-s", question: "Ship the billing fix now?", options: [{ label: "Ship it" }, { label: "Wait" }], context_md: "Why.", category: "approach" })),
    pushes: async () => (await table("push_ring")).map((r: any) => [r.type, r.title, r.body]),
    bell: async () => (await table("notifications")).filter((n: any) => n.type === "session_blocked").map((n: any) => ({ says: n.message, read: n.read, quiet: !!n.quiet })),
    texts: async () => (await table("channel_messages")).filter((r: any) => r.kind === "blocked"),
  };
}

const ring = (ask: string) => ["session_blocked", "Billing fix", ask];

test("rings once per ask, with the ask, and a new ask rings again", async () => {
  const p = await phone();
  await p.pin(note("say go on the mockup", "Live on 1 of 4."));
  await p.flush();
  await p.pin(note("say go on the mockup", "Live on 4 of 4."));
  await p.pin("Merging two pages.", "working");
  await p.pin(note("say go on the mockup"));
  await p.flush();
  expect(await p.pushes()).toEqual([ring("say go on the mockup")]);
  expect(await p.bell()).toEqual([{ says: "say go on the mockup", read: false, quiet: true }]);
  await p.pin(note("pick a name"));
  await p.flush();
  expect((await p.pushes()).at(-1)).toEqual(ring("pick a name"));
  expect(await p.bell()).toHaveLength(1);
});

test("two asks before the push goes are one push, with the latest", async () => {
  const p = await phone();
  await p.pin(note("say go on the mockup"));
  await p.pin(note("pick a name"));
  await p.flush();
  expect(await p.pushes()).toEqual([ring("pick a name")]);
});

test("an ask that stopped waiting before its push went still rings when it comes back", async () => {
  const p = await phone();
  await p.pin(note("say go on the mockup"));
  await p.pin("Checking first.", "working");
  await p.flush();
  expect([await p.pushes(), await p.bell()]).toEqual([[], []]);
  await p.pin(note("say go on the mockup"));
  await p.flush();
  expect(await p.pushes()).toHaveLength(1);
});

test("the person's message clears the bell, and the same ask after it is a new one", async () => {
  const p = await phone();
  await p.pin(note("sign in again"));
  await p.flush();
  await p.run(async (ctx) => void (await enqueuePendingMessage(ctx, await ctx.db.get(p.ids.work), p.ids.ash, { content: "done", human: true } as any)));
  expect(await p.bell()).toEqual([{ says: "sign in again", read: true, quiet: false }]);
  await p.pin(note("sign in again"));
  await p.flush();
  expect(await p.pushes()).toHaveLength(2);
});

test("a card that asks the same thing rings alone, posted before the pin or after it", async () => {
  for (const cardFirst of [true, false]) {
    const p = await phone();
    if (cardFirst) await p.card();
    await p.pin(note("ship the billing fix, yes or no"));
    if (!cardFirst) await p.card();
    await p.flush();
    expect((await p.pushes()).map((r: any) => r[0])).toEqual(["decision_waiting"]);
    expect(await p.bell()).toEqual([]);
  }
});

test("a card about something else does not hide the ask", async () => {
  const p = await phone();
  await p.card();
  await p.pin(note("sign in to the host"));
  await p.flush();
  expect((await p.pushes()).map((r: any) => r[0]).sort()).toEqual(["decision_waiting", "session_blocked"]);
});

test("a card its readers still have holds the push until they refuse it", async () => {
  const p = await phone();
  const d = await p.card();
  const status = (s: string) => p.run((ctx) => ctx.db.patch(d.id, { status: s }));
  await status("checking");
  await p.pin(note("ship the billing fix, yes or no"));
  await p.flush();
  expect(await p.pushes()).toEqual([]);
  await status("withdrawn");
  await p.flush();
  expect(await p.pushes()).toEqual([ring("ship the billing fix, yes or no")]);
});

test("one phone channel: a text when blocked texts are on, the push when they are off", async () => {
  for (const texts of [true, false]) {
    const p = await phone({ texts });
    await p.pin(note("pick a name"));
    await p.flush();
    expect([(await p.texts()).length, (await p.pushes()).length]).toEqual(texts ? [1, 0] : [0, 1]);
    expect(await p.bell()).toHaveLength(1);
  }
});

test("the session's own \"waiting for you\" stands down for the ask", async () => {
  const p = await phone();
  const idle = () => p.run(async (ctx) => deliverSessionNotificationToParties(ctx, await ctx.db.get(p.ids.work), "session_idle", "Billing fix", "Waiting for you"));
  await p.pin(note("pick a name"));
  expect(await idle()).toBe(false);
  await p.pin("Going on.", "working");
  expect(await idle()).toBe(true);
});

test("the Decisions switch turns it off, bell included", async () => {
  const p = await phone({ prefs: { decision: false } });
  await p.pin(note("pick a name"));
  await p.flush();
  expect([await p.pushes(), await p.bell()]).toEqual([[], []]);
});
