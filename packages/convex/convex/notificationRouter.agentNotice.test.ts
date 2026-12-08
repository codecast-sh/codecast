// `cast alert` (notificationRouter.alertFromCli): an agent alerts the person
// who owns its session and nobody else, a few times per window at most, under
// its own "Agent alerts" switch, through the ordinary push outbox.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { performPushFlush } from "./pushRouter";
import { AGENT_NOTICE_PER_WINDOW } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);

const ADA_TOKEN = "cli_ada_secret";
const BO_TOKEN = "cli_bo_secret";

async function setup() {
  const t = convexTest(schema, allModules);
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
    const boConv = await session(bo, "sess-bo", "Bo's work");
    return { ada, bo, adaConv, adaConv2, boConv };
  });
  const alert = (args: Record<string, unknown>) =>
    t.mutation(api.notificationRouter.alertFromCli, { api_token: ADA_TOKEN, session_id: "sess-ada", title: "Deploy blocked", body: "Waiting on the DNS change", ...args } as any);
  const notices = () => t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.type === "agent_notice"));
  const outbox = () => t.run(async (ctx: any) => ctx.db.query("push_outbox").collect());
  return { t, ...ids, alert, notices, outbox };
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

  test("a link must be https or a codecast path, and lands as the notification's target", async () => {
    const { alert, notices } = await setup();
    expect((await alert({ link: "http://example.com" })).ok).toBe(false);
    expect((await alert({ link: "javascript:alert(1)" })).ok).toBe(false);
    expect((await alert({ link: "https://github.com/acme/app/pull/12" })).ok).toBe(true);
    expect((await alert({ link: "/tasks/ct-12" })).ok).toBe(true);
    expect((await notices()).map((n: any) => n.link)).toEqual(["https://github.com/acme/app/pull/12", "/tasks/ct-12"]);
  });

  test("an overlong title is refused rather than clipped", async () => {
    const { alert, notices } = await setup();
    expect((await alert({ title: "x".repeat(500) })).ok).toBe(false);
    expect(await notices()).toHaveLength(0);
  });
});

describe("cast alert delivery", () => {
  test("turning Agent alerts off sends no push and writes no row", async () => {
    const { t, alert, notices, outbox, ada } = await setup();
    await t.run(async (ctx: any) => ctx.db.patch(ada, { notification_preferences: { team_session_start: true, mention: true, permission_request: true, agent_notice: false } }));
    expect(await alert({})).toEqual({ ok: true, delivered: false });
    expect(await notices()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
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
