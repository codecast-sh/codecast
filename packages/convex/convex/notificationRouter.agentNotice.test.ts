// `cast alert` (notificationRouter.alertFromCli): an agent alerts the person
// who owns its session and nobody else, a few times per window at most, under
// its own "Agent alerts" switch, through the ordinary push outbox.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { performPushFlush } from "./pushRouter";
import { AGENT_NOTICE_BODY_MAX, AGENT_NOTICE_LINK_MAX, AGENT_NOTICE_PER_WINDOW, AGENT_NOTICE_TITLE_MAX, AGENT_NOTICE_USER_PER_WINDOW } from "@codecast/shared/contracts/agentNotice";
import { agentNoticeExpoMessage } from "./notificationRouter";
import { expoWireLimit } from "./lib/pushRelay";
import { EXPO_PUSH_MESSAGE_MAX_BYTES, expoPushMessageBytes, utf8ByteLength } from "./lib/expoPushMessage";

setDefaultTimeout(60_000);

const ADA_TOKEN = "cli_ada_secret";
const BO_TOKEN = "cli_bo_secret";
const realFetch = globalThis.fetch;
// Each test's alerts leave push flushes pending; cancel them, or they fire
// into a later test's fetch stub and add wires it did not send.
const worlds: ReturnType<typeof convexTest>[] = [];
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx: any) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
    });
  }
});

async function setup() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada", push_token: "ExponentPushToken[ada]", notifications_enabled: true, machine_wide_presence: false });
    const bo = await ctx.db.insert("users", { name: "Bo", push_token: "ExponentPushToken[bo]", notifications_enabled: true, machine_wide_presence: false });
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(ADA_TOKEN), name: "cli", created_at: 1, last_used_at: 1 });
    await ctx.db.insert("api_tokens", { user_id: bo, token_hash: await hashToken(BO_TOKEN), name: "cli", created_at: 1, last_used_at: 1 });
    const session = (user: Id<"users">, session_id: string, title: string) => ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id, title, started_at: 1, updated_at: 1,
      message_count: 0, is_private: true, status: "active",
    });
    const adaConv = await session(ada, "sess-ada", "Billing fix");
    const adaConv2 = await session(ada, "sess-ada-2", "Docs pass");
    const adaConvs = [adaConv, adaConv2];
    for (const n of [3, 4, 5]) adaConvs.push(await session(ada, `sess-ada-${n}`, `Session ${n}`));
    const boConv = await session(bo, "sess-bo", "Bo's work");
    return { ada, bo, adaConv, adaConv2, adaConvs, boConv };
  });
  const alert = (args: Record<string, unknown>) =>
    t.mutation(api.notificationRouter.alertFromCli, { api_token: ADA_TOKEN, session_id: "sess-ada", title: "Deploy blocked", body: "Waiting on the DNS change", ...args } as any);
  const notices = () => t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.type === "agent_notice"));
  const outbox = () => t.run(async (ctx: any) => ctx.db.query("push_outbox").collect());
  const budgets = () => t.run(async (ctx: any) =>
    (await ctx.db.query("ip_rate_limits").collect()).filter((r: any) => r.key.startsWith("agent-notice:")));
  return { t, ...ids, alert, notices, outbox, budgets };
}

describe("cast alert reaches only the session's owner", () => {
  test("the owner gets a bell row and a queued push naming the session and the alert", async () => {
    const { alert, notices, outbox, ada, adaConv } = await setup();
    expect(await alert({})).toEqual({ ok: true, delivered: true });
    const [row] = await notices();
    expect(row).toMatchObject({
      recipient_user_id: ada, entity_type: "conversation", entity_id: String(adaConv), conversation_id: adaConv,
      actor_name: "Billing fix", message: "Deploy blocked: Waiting on the DNS change", read: false,
    });
    const [push] = await outbox();
    expect(push).toMatchObject({ user_id: ada, type: "agent_notice", title: "Billing fix", subtitle: "Deploy blocked", body: "Waiting on the DNS change" });
  });

  test("a token cannot alert through someone else's session", async () => {
    const { alert, notices, outbox } = await setup();
    const r = await alert({ session_id: "sess-bo" });
    expect(r.ok).toBe(false);
    expect(await notices()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  test("a shared session id resolves the caller's row behind another owner's", async () => {
    const { t, alert, notices, ada, bo } = await setup();
    const adaShared = await t.run(async (ctx: any) => {
      const session = (user: Id<"users">) => ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", session_id: "sess-shared", title: "Shared session",
        started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active",
      });
      await session(bo);
      return session(ada);
    });
    expect(await alert({ session_id: "sess-shared" })).toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).toMatchObject({ recipient_user_id: ada, conversation_id: adaShared });
  });

  test("outside a session, or with an unknown one, nothing is sent", async () => {
    const { alert, notices } = await setup();
    expect((await alert({ session_id: undefined })).ok).toBe(false);
    expect((await alert({ session_id: "sess-nobody" })).ok).toBe(false);
    expect(await notices()).toHaveLength(0);
  });

  test("the mutation takes no recipient: an extra field naming one is refused", async () => {
    const { alert, bo, notices } = await setup();
    await expect(alert({ recipient_user_id: bo })).rejects.toThrow();
    expect(await notices()).toHaveLength(0);
  });

  test("a bad token sends nothing", async () => {
    const { t, notices } = await setup();
    const r = await t.mutation(api.notificationRouter.alertFromCli, { api_token: "nope", session_id: "sess-ada", title: "x" });
    expect(r).toEqual({ ok: false, error: "Unauthorized" });
    expect(await notices()).toHaveLength(0);
  });
});

describe("cast alert limits", () => {
  test(`a session may send ${AGENT_NOTICE_PER_WINDOW} alerts per window; another session keeps its own budget`, async () => {
    const { alert, notices } = await setup();
    for (let i = 0; i < AGENT_NOTICE_PER_WINDOW; i++) expect((await alert({ title: `Alert ${i}` })).ok).toBe(true);
    const over = await alert({ title: "One too many" });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain("try again in");
    expect((await alert({ session_id: "sess-ada-2", title: "Other session" })).ok).toBe(true);
    expect(await notices()).toHaveLength(AGENT_NOTICE_PER_WINDOW + 1);
  });

  test(`one person may receive ${AGENT_NOTICE_USER_PER_WINDOW} alerts across five sessions; another account is unaffected`, async () => {
    const { t, alert, notices, budgets, ada, adaConv } = await setup();
    const sessions = ["sess-ada", "sess-ada-2", "sess-ada-3", "sess-ada-4", "sess-ada-5"];
    for (const session_id of sessions) {
      for (let i = 0; i < 4; i++) expect((await alert({ session_id, title: `${session_id} alert ${i}` })).ok).toBe(true);
    }
    expect(await notices()).toHaveLength(AGENT_NOTICE_USER_PER_WINDOW);

    // Dedup precedes either limiter, so this unread repeat neither fails nor spends.
    expect(await alert({ title: "sess-ada alert 0" })).toEqual({ ok: true, delivered: true });
    const over = await alert({ title: "One too many across the account" });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error).toContain(`${AGENT_NOTICE_USER_PER_WINDOW} alerts`);
    // The first session has one conversation slot left; the account window refused this.
    const adaBudgets = await budgets();
    expect(adaBudgets.find((r: any) => r.key === `agent-notice:user:${ada}`)?.count).toBe(AGENT_NOTICE_USER_PER_WINDOW);
    expect(adaBudgets.find((r: any) => r.key === `agent-notice:conversation:${adaConv}`)?.count).toBe(4);
    expect(adaBudgets.filter((r: any) => r.key.startsWith("agent-notice:conversation:") && r.count === 4)).toHaveLength(5);

    expect(await t.mutation(api.notificationRouter.alertFromCli, {
      api_token: BO_TOKEN, session_id: "sess-bo", title: "Bo still has a budget",
    })).toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(AGENT_NOTICE_USER_PER_WINDOW + 1);
    expect((await budgets()).find((r: any) => r.key === `agent-notice:user:${ada}`)?.count).toBe(AGENT_NOTICE_USER_PER_WINDOW);
  });

  test("an unread identical alert is idempotent; changed text sends and a read original may repeat", async () => {
    const { t, alert, notices, outbox, budgets, ada, adaConv } = await setup();
    expect(await alert({})).toEqual({ ok: true, delivered: true });
    expect(await alert({ title: " Deploy\nblocked ", body: " Waiting on the DNS change " }))
      .toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
    expect((await budgets()).every((r: any) => r.count === 1)).toBe(true);

    expect((await alert({ body: "Waiting on the DNS change!" })).ok).toBe(true);
    expect(await notices()).toHaveLength(2);
    const changed = (await notices()).find((n: any) => n.message.endsWith("change!"));
    await t.run(async (ctx: any) => ctx.db.patch(changed._id, { read: true }));
    expect((await alert({ body: "Waiting on the DNS change!" })).ok).toBe(true);
    expect(await notices()).toHaveLength(3);
    expect(await outbox()).toHaveLength(3);
    const rows = await budgets();
    expect(rows.find((r: any) => r.key === `agent-notice:user:${ada}`)?.count).toBe(3);
    expect(rows.find((r: any) => r.key === `agent-notice:conversation:${adaConv}`)?.count).toBe(3);
  });

  test("a changed link or urgent upgrade patches the unread row and its pending push", async () => {
    const { alert, notices, outbox, budgets } = await setup();
    expect(await alert({})).toEqual({ ok: true, delivered: true });
    expect(await alert({ link: "/tasks/ct-12" })).toEqual({ ok: true, delivered: true });
    expect((await notices())[0]).toMatchObject({ link: "/tasks/ct-12" });
    expect((await outbox())[0].data).toMatchObject({ link: "/tasks/ct-12" });
    expect((await outbox())[0].data.timeSensitive).toBeUndefined();

    expect(await alert({ urgent: true, link: "/tasks/ct-12" })).toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).toMatchObject({ link: "/tasks/ct-12", time_sensitive: true });
    expect(await outbox()).toHaveLength(1);
    expect((await outbox())[0].data).toMatchObject({ link: "/tasks/ct-12", timeSensitive: true });

    // Exact urgent retries and plain retries of the upgraded row stay idempotent.
    expect(await alert({ urgent: true, link: "/tasks/ct-12" })).toEqual({ ok: true, delivered: true });
    expect(await alert({ link: "/tasks/ct-12" })).toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
    expect((await budgets()).every((r: any) => r.count === 3)).toBe(true);
  });

  test("an urgent link upgrade after the first push flushed enqueues the new delivery", async () => {
    const { t, alert, notices, outbox, budgets, ada } = await setup();
    const flush = () => t.run(async (ctx: any) => {
      for (const row of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(row._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, ada);
      return ctx.db.query("push_ring").collect();
    });
    await alert({ link: "/tasks/ct-11" });
    expect(await flush()).toHaveLength(1);
    expect(await alert({ urgent: true, link: "/tasks/ct-12" })).toEqual({ ok: true, delivered: true });
    expect(await notices()).toHaveLength(1);
    expect(await outbox()).toHaveLength(1);
    await alert({ urgent: true, link: "/tasks/ct-12" });
    expect(await outbox()).toHaveLength(1);

    const ring = await flush();
    expect(ring).toHaveLength(2);
    expect(ring.sort((a: any, b: any) => b.seq - a.seq)[0]).toMatchObject({
      interruption_level: "time-sensitive", data: { link: "/tasks/ct-12" },
    });
    expect((await budgets()).every((r: any) => r.count === 2)).toBe(true);
  });

  test("a link must be https or a codecast path, and lands as the notification's target", async () => {
    const { alert, notices } = await setup();
    expect((await alert({ link: "http://example.com" })).ok).toBe(false);
    expect((await alert({ link: "javascript:alert(1)" })).ok).toBe(false);
    expect((await alert({ title: "External link", link: "https://github.com/acme/app/pull/12" })).ok).toBe(true);
    expect((await alert({ title: "Internal link", link: "/tasks/ct-12" })).ok).toBe(true);
    expect((await notices()).map((n: any) => n.link)).toEqual(["https://github.com/acme/app/pull/12", "/tasks/ct-12"]);
  });

  test("an overlong title is refused rather than clipped", async () => {
    const { alert, notices } = await setup();
    expect((await alert({ title: "x".repeat(500) })).ok).toBe(false);
    expect(await notices()).toHaveLength(0);
  });
});

describe("cast alert Expo byte budget", () => {
  test("under a relay the preflight holds the message to the limit less the stamp reserve", async () => {
    const { alert, notices, adaConv } = await setup();
    const title = "€".repeat(AGENT_NOTICE_TITLE_MAX);
    const body = "€".repeat(AGENT_NOTICE_BODY_MAX);
    const base = { pushToken: "ExponentPushToken[ada]", sessionLabel: "Billing fix", title, body, conversationId: String(adaConv), project: null, strip: false };
    const prefix = "https://example.com/";
    const size = (link: string) => expoPushMessageBytes(agentNoticeExpoMessage({ ...base, link }));
    let n = 0;
    while (size(prefix + "a".repeat(n + 1)) <= EXPO_PUSH_MESSAGE_MAX_BYTES) n++;
    const link = prefix + "a".repeat(n);
    expect(size(link)).toBe(EXPO_PUSH_MESSAGE_MAX_BYTES);
    const saved = [process.env.PUSH_RELAY_URL, process.env.PUSH_RELAY_TOKEN];
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    try {
      const result = await alert({ title, body, link });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(`maximum ${expoWireLimit(true)}`);
      expect(expoWireLimit(true)).toBeLessThan(EXPO_PUSH_MESSAGE_MAX_BYTES);
      expect(await notices()).toHaveLength(0);
    } finally {
      for (const [i, k] of ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN"].entries()) {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      }
    }
  });

  test("a maximum multibyte title and body accept a tuned boundary link, and the real wire fits", async () => {
    const { t, alert, ada, adaConv } = await setup();
    const title = "€".repeat(AGENT_NOTICE_TITLE_MAX);
    const body = "€".repeat(AGENT_NOTICE_BODY_MAX);
    const base = {
      pushToken: "ExponentPushToken[ada]", sessionLabel: "Billing fix", title, body,
      conversationId: String(adaConv), project: null, strip: false,
    };
    const prefix = "https://example.com/";
    const size = (link: string) => expoPushMessageBytes(agentNoticeExpoMessage({ ...base, link }));
    let accepted = 0;
    let refused = AGENT_NOTICE_LINK_MAX - prefix.length;
    expect(size(prefix)).toBeLessThanOrEqual(EXPO_PUSH_MESSAGE_MAX_BYTES);
    while (accepted < refused) {
      const mid = Math.ceil((accepted + refused) / 2);
      if (size(prefix + "a".repeat(mid)) <= EXPO_PUSH_MESSAGE_MAX_BYTES) accepted = mid;
      else refused = mid - 1;
    }
    const link = prefix + "a".repeat(accepted);
    expect(size(link)).toBe(EXPO_PUSH_MESSAGE_MAX_BYTES);
    expect(size(link + "a")).toBeGreaterThan(EXPO_PUSH_MESSAGE_MAX_BYTES);
    expect(await alert({ title, body, link })).toEqual({ ok: true, delivered: true });

    const wires: string[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      wires.push(init.body);
      return new Response(JSON.stringify({ data: { status: "ok", id: "ticket-boundary" } }));
    }) as any;
    await t.run(async (ctx: any) => {
      for (const row of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(row._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, ada);
    });
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
    expect(wires).toHaveLength(1);
    const actualBytes = utf8ByteLength(wires[0]);
    expect(actualBytes).toBeLessThanOrEqual(EXPO_PUSH_MESSAGE_MAX_BYTES);
    expect(actualBytes).toBeGreaterThan(EXPO_PUSH_MESSAGE_MAX_BYTES - 100);
    expect(JSON.parse(wires[0]).data.link).toBe(link);
  });

  test("maximum multibyte text and a near-max link refuse before any row or budget write", async () => {
    const { t, alert, notices, outbox, budgets, adaConv } = await setup();
    const title = "€".repeat(AGENT_NOTICE_TITLE_MAX);
    const body = "€".repeat(AGENT_NOTICE_BODY_MAX);
    const link = "https://example.com/" + "a".repeat(AGENT_NOTICE_LINK_MAX - "https://example.com/".length);
    expect(expoPushMessageBytes(agentNoticeExpoMessage({
      pushToken: "ExponentPushToken[ada]", sessionLabel: "Billing fix", title, body, link,
      conversationId: String(adaConv), project: null, strip: false,
    }))).toBeGreaterThan(EXPO_PUSH_MESSAGE_MAX_BYTES);
    const result = await alert({ title, body, link });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(`${EXPO_PUSH_MESSAGE_MAX_BYTES}`);
    expect(await notices()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
    expect(await budgets()).toHaveLength(0);
    expect(await t.run(async (ctx: any) => ctx.db.query("push_ring").collect())).toHaveLength(0);
  });
});

describe("cast alert delivery", () => {
  test("turning Agent alerts off sends no push and writes no row", async () => {
    const { t, alert, notices, outbox, budgets, ada } = await setup();
    await t.run(async (ctx: any) => ctx.db.patch(ada, { notification_preferences: { team_session_start: true, mention: true, permission_request: true, agent_notice: false } }));
    expect(await alert({})).toEqual({ ok: true, delivered: false });
    expect(await notices()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
    expect(await budgets()).toHaveLength(0);
  });

  test("turning mentions off leaves agent alerts on", async () => {
    const { t, alert, outbox, ada } = await setup();
    await t.run(async (ctx: any) => ctx.db.patch(ada, { notification_preferences: { team_session_start: true, mention: false, permission_request: true } }));
    expect(await alert({})).toEqual({ ok: true, delivered: true });
    expect(await outbox()).toHaveLength(1);
  });

  test("--urgent sends the push time-sensitive; a plain alert does not", async () => {
    const { t, alert, ada } = await setup();
    const flushed = async () => t.run(async (ctx: any) => {
      for (const row of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(row._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, ada);
      const ring = await ctx.db.query("push_ring").collect();
      return ring.sort((a: any, b: any) => b.seq - a.seq)[0];
    });
    await alert({ urgent: true });
    expect((await flushed()).interruption_level).toBe("time-sensitive");
    await alert({ title: "Just so you know" });
    expect((await flushed()).interruption_level).toBeUndefined();
  });

  test("reading the alert before the push goes out cancels the push", async () => {
    const { t, alert, notices, ada } = await setup();
    await alert({});
    const [row] = await notices();
    const ring = await t.run(async (ctx: any) => {
      await ctx.db.patch(row._id, { read: true });
      for (const r of await ctx.db.query("push_outbox").collect()) await ctx.db.patch(r._id, { due_at: Date.now() - 1 });
      await performPushFlush(ctx, ada);
      return ctx.db.query("push_ring").collect();
    });
    expect(ring).toHaveLength(0);
  });
});
