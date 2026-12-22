import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { addTeamMember } from "./teams";
import { performSessionSend } from "./pendingMessages";
import { hideWorld, MIA } from "./hideEmail.testkit";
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

  test("is not the speaker's name on a recording she makes, from an old client or a new one, or on a row stored before", async () => {
    const w = await hideWorld(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { features: { calls: true, org: true, transcripts: true } }));
    const id = await w.t.run((ctx: any) => ctx.db.insert("transcripts", { room_key: "rec:abcdefgh-1234", team_id: w.team, started_by: w.mia, status: "live", started_at: Date.now(), routes: [], last_seq: 0 } as any));
    // An older client sends the address as the speaker's name.
    await w.as(w.mia).mutation(api.transcripts.appendSegments, { transcript_id: id, segments: [{ speaker_id: String(w.mia), speaker_name: MIA, text: "hello", t0: 0, t1: 5 }] });
    // A row written before the server named speakers still holds it.
    await w.t.run((ctx: any) => ctx.db.insert("transcript_segments", { transcript_id: id, seq: 2, speaker_id: "mic", speaker_name: MIA, text: "old", t0: 6, t1: 7 }));
    await w.as(w.mia).mutation(api.transcripts.setRecordingScope, { transcript_id: id, team_id: w.team });
    const stored = await w.t.run((ctx: any) => ctx.db.query("transcript_segments").collect());
    expect(JSON.stringify(stored.filter((s: any) => s.seq === 1))).not.toMatch(MARKER);
    const seen: any = await w.as(w.max).query(api.transcripts.webGetCall, { transcript_id: id });
    expect(seen?.segments?.length).toBe(2);
    expect(JSON.stringify(seen)).not.toMatch(MARKER);
  });

  test("is signed as the neutral word, not a teammate or her address, on a plain direct send into a teammate's session", async () => {
    const w = await hideWorld(true);
    const now = Date.now();
    const stored = await w.t.run(async (ctx: any) => {
      const conv = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-jxbcdef", short_id: "jxbcdef", started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T", workspace: `team:${w.team}` });
      await ctx.db.insert("collab_grants", { conversation_id: conv, grantee_user_id: w.mia, owner_user_id: w.max, status: "granted", created_at: now, updated_at: now });
      await ctx.db.insert("managed_sessions", { user_id: w.max, conversation_id: conv, session_id: "s-jxbcdef", last_heartbeat: Date.now() - 5000, agent_status: "idle" });
      await performSessionSend(ctx, w.mia, { to: "jxbcdef", body: "hello there", direct: true });
      return (await ctx.db.query("pending_messages").collect()).map((p: any) => p.content as string);
    });
    expect(stored.length).toBeGreaterThan(0);
    for (const c of stored) { expect(c).not.toMatch(MARKER); expect(c).not.toMatch(/a teammate/); expect(c).toContain("Teammate"); }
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
