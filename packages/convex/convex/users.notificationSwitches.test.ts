// The notification switches and the Lock Screen strip, under convex-test: the
// master "Push Notifications" switch and the Lock Screen switch beneath it
// each turn the strip off, so flipping either asks for a refresh at once (the
// refresh ends a running activity). Before, the mutation compared the Lock
// Screen value after its own patch and the master switch never asked at all,
// so a person who turned notifications off kept the strip in their Dynamic
// Island.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

async function setup(user: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ana = await t.run(async (ctx) => {
    const id = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true, push_token: "ExponentPushToken[ana]", ...user } as any);
    await ctx.db.insert("live_activities", {
      user_id: id,
      environment: "production",
      push_to_start_token: "start-token",
      activity_id: "act1",
      activity_token: "act-token",
      updated_at: Date.now() - 60_000,
    } as any);
    return id;
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  const refreshAsks = async () =>
    (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((job: any) =>
      String(job.name).includes("liveActivity"),
    );
  return { t, ana, as, refreshAsks };
}

describe("updateNotificationPreferences and the Lock Screen strip", () => {
  test("turning Push Notifications off asks for a refresh", async () => {
    const { ana, as, refreshAsks } = await setup();
    await as(ana).mutation(api.users.updateNotificationPreferences, { notifications_enabled: false });
    expect(await refreshAsks()).toHaveLength(1);
  });

  test("turning Push Notifications back on asks for one too", async () => {
    const { ana, as, refreshAsks } = await setup({ notifications_enabled: false });
    await as(ana).mutation(api.users.updateNotificationPreferences, { notifications_enabled: true });
    expect(await refreshAsks()).toHaveLength(1);
  });

  test("turning the Lock Screen switch off asks for a refresh", async () => {
    const { ana, as, refreshAsks } = await setup({ notification_preferences: { team_session_start: true, mention: true, permission_request: true } });
    await as(ana).mutation(api.users.updateNotificationPreferences, {
      notification_preferences: { team_session_start: true, mention: true, permission_request: true, live_activity: false },
    });
    expect(await refreshAsks()).toHaveLength(1);
  });

  test("a change that leaves the strip as it was asks nothing", async () => {
    const { ana, as, refreshAsks } = await setup({ notification_preferences: { team_session_start: true, mention: true, permission_request: true } });
    await as(ana).mutation(api.users.updateNotificationPreferences, {
      notification_preferences: { team_session_start: false, mention: true, permission_request: true },
    });
    await as(ana).mutation(api.users.updateNotificationPreferences, { machine_wide_presence: false });
    expect(await refreshAsks()).toHaveLength(0);
  });

  test("the Lock Screen switch under a master that is off changes nothing on the phone", async () => {
    const { ana, as, refreshAsks } = await setup({
      notifications_enabled: false,
      notification_preferences: { team_session_start: true, mention: true, permission_request: true },
    });
    await as(ana).mutation(api.users.updateNotificationPreferences, {
      notification_preferences: { team_session_start: true, mention: true, permission_request: true, live_activity: false },
    });
    expect(await refreshAsks()).toHaveLength(0);
  });
});
