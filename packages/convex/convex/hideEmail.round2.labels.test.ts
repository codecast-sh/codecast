import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { addTeamMember } from "./teams";
import { hideWorld } from "./hideEmail.testkit";
import { sweepWorld } from "./hideEmail.sweep.testkit";

setDefaultTimeout(60_000);
const MARKER = /mia\.cole/i;

describe("a nameless person who hides her address", () => {
  test("is not named by it in the notification to the admins when she asks to join", async () => {
    const w = await hideWorld(true);
    const asker = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.team, { discoverable_domain: "example.dev" });
      return ctx.db.insert("users", { email: "mia.cole@example.dev", hide_email: true, emailVerificationTime: 1 });
    });
    expect(await w.as(asker).mutation(api.teamDiscovery.requestToJoin, { team_id: w.team })).toEqual({ status: "pending" });
    const jobs = await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
    const asked = jobs.filter((j: any) => j.args[0]?.event_type === "team_join_request");
    expect(asked.length).toBeGreaterThan(0);
    expect(JSON.stringify(asked.map((j: any) => j.args))).not.toMatch(MARKER);
  });

  test("is not named by it in the stored activity of the team she joins", async () => {
    const w = await hideWorld(true);
    const stranger = await w.t.run((ctx: any) => ctx.db.insert("users", { email: "mia.cole@example.dev", hide_email: true }));
    await w.t.run(async (ctx: any) => {
      const team = await ctx.db.get(w.team);
      await addTeamMember(ctx, stranger, team, "invite", stranger, { skipSeatCheck: true });
    });
    const jobs = await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
    const activity = jobs.filter((j: any) => /recordTeamActivity/.test(j.name));
    expect(activity.length).toBe(1);
    expect(JSON.stringify(activity[0].args)).not.toMatch(MARKER);
  });

  test("is not the author's name on the line pushed to Slack", async () => {
    const sw = await sweepWorld();
    const messageId = sw.ids.chat_messages;
    expect(messageId).toBeDefined();
    await sw.w.t.run(async (ctx: any) => {
      await ctx.db.patch(sw.ids.slack_channel_links, { kind: "channel", chat_channel_id: sw.ids.chat_channels });
      await ctx.db.patch(messageId, { attachments: [], origin: undefined, origin_session_title: undefined, author_kind: "user" });
    });
    const ctx: any = await sw.w.t.query(internal.slackSync.pushContext, { message_id: messageId });
    // A null answer would make this pass for nothing: the filled rows must reach the author's name.
    expect(ctx).not.toBeNull();
    expect(ctx.author.name).not.toMatch(MARKER);
  });
});
