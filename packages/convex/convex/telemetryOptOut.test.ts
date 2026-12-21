// The server's half of a person's telemetry opt-out (users.telemetry_opt_out, lib/telemetryOptOut.ts): every
// endpoint and sender that takes telemetry about a person refuses it once they turned the setting on, and
// keeps taking it for everyone else.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken, presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { captureUnlessOptedOut } from "./analytics";

const json = { "Content-Type": "application/json" };

async function setup() {
  const t = convexTest(schema, allModules);
  const people = await t.run(async (ctx) => {
    const quiet = await ctx.db.insert("users", { name: "Quin", email: "quin@acme.dev", telemetry_opt_out: true } as any);
    const loud = await ctx.db.insert("users", { name: "Lou", email: "lou@acme.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: quiet, token_hash: await hashToken("quiet_secret"), name: "mac", created_at: 1, last_used_at: 1 });
    await ctx.db.insert("api_tokens", { user_id: loud, token_hash: await hashToken("loud_secret"), name: "mac", created_at: 1, last_used_at: 1 });
    return { quiet, loud };
  });
  const logs = (userId: Id<"users">) => t.run(async (ctx) => (await ctx.db.query("daemon_logs").collect()).filter((l) => l.user_id === userId));
  return { t, ...people, logs };
}

describe("daemon logs: /cli/log, /cli/log-batch and the mutation behind both", () => {
  test("/cli/log keeps a line from someone who did not opt out and answers 200 with nothing kept for someone who did", async () => {
    const { t, quiet, loud, logs } = await setup();
    const post = (secret: string) =>
      t.fetch("/cli/log", { method: "POST", headers: json, body: JSON.stringify({ api_token: presentToken(secret), level: "error", message: "boom in session abc" }) });
    expect((await post("loud_secret")).status).toBe(200);
    const res = await post("quiet_secret");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect((await logs(loud)).map((l) => l.message)).toEqual(["boom in session abc"]);
    expect(await logs(quiet)).toEqual([]);
  });

  test("/cli/log-batch keeps a batch from someone who did not opt out and answers 200 with nothing kept for someone who did", async () => {
    const { t, quiet, loud, logs } = await setup();
    const batch = [{ level: "warn", message: "disk slow" }, { level: "error", message: "spawn failed", metadata: { command: "claude" } }];
    const post = (secret: string) => t.fetch("/cli/log-batch", { method: "POST", headers: json, body: JSON.stringify({ api_token: presentToken(secret), logs: batch }) });
    expect((await post("loud_secret")).status).toBe(200);
    expect((await post("quiet_secret")).status).toBe(200);
    expect((await logs(loud)).length).toBe(2);
    expect(await logs(quiet)).toEqual([]);
  });

  test("a token that is wrong is still refused, the setting does not hide it", async () => {
    const { t } = await setup();
    const res = await t.fetch("/cli/log", { method: "POST", headers: json, body: JSON.stringify({ api_token: presentToken("nobody_secret"), level: "error", message: "x" }) });
    expect(res.status).toBe(500);
  });

  test("the offline alert the server writes for a silent daemon skips someone who opted out", async () => {
    const { t, quiet, loud, logs } = await setup();
    await t.run(async (ctx) => {
      for (const id of [quiet, loud]) await ctx.db.patch(id, { last_heartbeat: Date.now() - 30 * 60_000 });
    });
    await t.mutation(internal.daemonLogs.checkDaemonHealth, {});
    expect((await logs(loud)).map((l) => l.metadata?.error_code)).toEqual(["server_offline_detected"]);
    expect(await logs(quiet)).toEqual([]);
  });
});

describe("the ingest door: /cli/ingest", () => {
  async function source(t: ReturnType<typeof convexTest>, owner: Id<"users">) {
    const made = await t.withIdentity({ subject: `${owner}|session` }).mutation(api.ingest.createSource, { workspace: "personal", name: "web", provider: "sdk" });
    return made.ingest_key as string;
  }
  const err = (message: string, user?: { id: string }) => ({ type: "error", message, at: Date.now(), ...(user ? { user } : {}) });
  const post = (t: ReturnType<typeof convexTest>, key: string, items: unknown[]) =>
    t.fetch(`/cli/ingest/${key}`, { method: "POST", headers: json, body: JSON.stringify({ sdk: { name: "test", version: "1" }, items }) });
  const groups = (t: ReturnType<typeof convexTest>) => t.run(async (ctx) => (await ctx.db.query("event_groups").collect()).map((g) => g.title));

  test("an error from someone who did not opt out is kept", async () => {
    const { t, loud } = await setup();
    const res = await post(t, await source(t, loud), [err("loud failure", { id: String(loud) })]);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ accepted: 1, dropped: 0 });
    expect(await groups(t)).toEqual(["loud failure"]);
  });

  test("an error and a recording from someone who did, answered 202 so the SDK does not retry, are not kept", async () => {
    const { t, quiet, loud } = await setup();
    const key = await source(t, loud);
    const res = await post(t, key, [err("quiet failure", { id: String(quiet) }), { type: "replay", replay_id: "rp-1", user: { id: String(quiet) }, started_at: Date.now() }]);
    expect(res.status).toBe(202);
    expect(await groups(t)).toEqual([]);
    // Only the bare stub that refuses the chunks to come is left (telemetryOptOut.replays.test.ts).
    const kept = await t.run(async (ctx) => await ctx.db.query("replays").collect());
    expect(kept.map((r) => [r.external_id, r.workspace, r.user, r.chunk_keys])).toEqual([["rp-1", "opted-out", undefined, []]]);
  });

  test("a mixed batch keeps what names nobody, what names someone else and a user id that is no users row", async () => {
    const { t, quiet, loud } = await setup();
    const key = await source(t, loud);
    const res = await post(t, key, [
      err("by quiet", { id: String(quiet) }),
      err("by loud", { id: String(loud) }),
      err("by a customer of the product", { id: "customer-42" }),
      err("by nobody"),
      { type: "log", level: "error", message: "a log line", at: Date.now() },
    ]);
    expect(res.status).toBe(202);
    const kept = await groups(t);
    expect(kept).not.toContain("by quiet");
    expect(kept.sort()).toEqual(["a log line", "by a customer of the product", "by loud", "by nobody"]);
  });

  test("turning the setting off again lets the next batch in", async () => {
    const { t, quiet, loud } = await setup();
    const key = await source(t, loud);
    await t.withIdentity({ subject: `${quiet}|session` }).mutation(api.users.setTelemetryOptOut, { enabled: false });
    await post(t, key, [err("quiet again", { id: String(quiet) })]);
    expect(await groups(t)).toEqual(["quiet again"]);
  });
});

describe("backend PostHog events", () => {
  const args = (id: string) => ({ event: "cli_daemon_connected", distinctId: id, properties: { cli_version: "1" } });

  test("an event for someone who did not opt out is sent", async () => {
    const { t, loud } = await setup();
    const sent: string[] = [];
    const ctx = { runQuery: (ref: any, a: any) => t.query(ref, a) };
    expect(await captureUnlessOptedOut(ctx as any, args(String(loud)), async (_e, id) => void sent.push(id))).toBe(true);
    expect(sent).toEqual([String(loud)]);
  });

  test("an event for someone who did is skipped", async () => {
    const { t, quiet } = await setup();
    const sent: string[] = [];
    const ctx = { runQuery: (ref: any, a: any) => t.query(ref, a) };
    expect(await captureUnlessOptedOut(ctx as any, args(String(quiet)), async (_e, id) => void sent.push(id))).toBe(false);
    expect(sent).toEqual([]);
  });

  test("an id that is no user's is still sent, and a deployment with no key sends nothing and asks nothing", async () => {
    const { t } = await setup();
    const sent: string[] = [];
    const asked: unknown[] = [];
    const ctx = { runQuery: (ref: any, a: any) => (asked.push(a), t.query(ref, a)) };
    expect(await captureUnlessOptedOut(ctx as any, args("not-a-user-id"), async (_e, id) => void sent.push(id))).toBe(true);
    expect(sent).toEqual(["not-a-user-id"]);
    asked.length = 0;
    expect(await captureUnlessOptedOut(ctx as any, args("x"), undefined)).toBe(false);
    expect(asked).toEqual([]);
  });

  test("the scheduled action resolves for either person", async () => {
    const { t, quiet, loud } = await setup();
    await t.action(internal.analytics.capture, args(String(quiet)));
    await t.action(internal.analytics.capture, args(String(loud)));
  });
});

describe("the setting", () => {
  test("on stores true, off removes the field, and nobody else's row moves", async () => {
    const { t, quiet, loud } = await setup();
    const as = t.withIdentity({ subject: `${loud}|session` });
    await as.mutation(api.users.setTelemetryOptOut, { enabled: true });
    const row = (id: Id<"users">) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
    expect((await row(loud)).telemetry_opt_out).toBe(true);
    await as.mutation(api.users.setTelemetryOptOut, { enabled: false });
    expect("telemetry_opt_out" in (await row(loud))).toBe(false);
    expect((await row(quiet)).telemetry_opt_out).toBe(true);
  });

  test("it needs a signed-in person", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.users.setTelemetryOptOut, { enabled: true })).rejects.toThrow("Not authenticated");
  });

  test("the store dispatch writes it through the same mutation", async () => {
    const { t, loud } = await setup();
    const { SETTINGS_SIDE_EFFECTS } = await import("./dispatchSettings");
    await t.run(async (ctx) => {
      const as = { runMutation: (fn: any, a: any) => t.withIdentity({ subject: `${loud}|session` }).mutation(fn, a) };
      await SETTINGS_SIDE_EFFECTS.setTelemetryOptOut(as as any, loud, [true]);
    });
    expect(((await t.run(async (ctx) => ctx.db.get(loud))) as any).telemetry_opt_out).toBe(true);
  });
});
