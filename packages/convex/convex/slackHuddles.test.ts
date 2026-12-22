// Slack huddles for the desktop recorder (ct-94120): the huddle message lands
// as a huddle row instead of a mirrored line, the recorder finds the huddle
// its person is in, and announcing a recording posts the notice once.
import { describe, expect, test } from "bun:test";
import { ingestEvent } from "./slackSync";
import { announceRecording, myActiveHuddle, noteNotice, noticeTarget, recordingNoticeState } from "./slackHuddles";
import { canReadRoomlessCall } from "./callRooms";
import { ALICE, BOB, TEAM, LINK, WS, SLACK_CH, context, call, scheduledNames } from "./slackSync.testkit";

const now = Math.floor(Date.now() / 1000);
const room = (participants: string[], ended = false) => ({
  id: "R0HUDDLE",
  date_start: now - 60,
  date_end: ended ? now : 0,
  has_ended: ended,
  participants,
  participant_history: participants,
});
const huddleEvent = (participants: string[]) => ({ type: "message", subtype: "huddle_thread", channel: SLACK_CH, ts: "1766300000.000100", room: room(participants) });
const edited = (participants: string[], ended = false) => ({
  type: "message",
  subtype: "message_changed",
  channel: SLACK_CH,
  message: { subtype: "huddle_thread", ts: "1766300000.000100", room: room(participants, ended) },
});

function world() {
  return context(ALICE, {
    teams: [{ _id: TEAM, name: "Union", invite_code: "U", created_at: 1, features: { chat: true, calls: true } }],
    slack_huddles: [],
    slack_users: [
      { _id: "su-alice", workspace_id: WS, slack_user_id: "U0ALICE", name: "Alice", codecast_user_id: ALICE, fetched_at: 1 },
      { _id: "su-bob", workspace_id: WS, slack_user_id: "U0BOB", name: "Bob", codecast_user_id: BOB, fetched_at: 1 },
    ],
    transcripts: [
      { _id: "t-rec", room_key: "rec:3f2b6c1e-8a4d-4e2b-9c1a-7d5e4f3a2b10", team_id: "team-main", started_by: ALICE, status: "live", started_at: 1, routes: [], last_seq: 0 },
      { _id: "t-bob", room_key: "rec:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", team_id: "team-main", started_by: BOB, status: "live", started_at: 1, routes: [], last_seq: 0 },
    ],
  });
}

describe("slack huddles", () => {
  test("a huddle message and its edits keep one huddle row and mirror nothing", async () => {
    const ctx = world();
    expect((await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0BOB"]) })).status).toBe("huddle");
    expect((await call(ingestEvent, ctx, { event_id: "Eh2", workspace: WS, event: edited(["U0BOB", "U0ALICE"]) })).status).toBe("huddle");
    const rows = ctx.db._tables.slack_huddles;
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ link_id: LINK, thread_ts: "1766300000.000100", participants: ["U0BOB", "U0ALICE"], participant_history: ["U0BOB", "U0ALICE"] });
    expect(rows[0].room_fields).toContain("participants");
    expect(ctx.db._tables.slack_sync_events.length).toBe(0);
  });

  test("the recorder finds the huddle they are in, and not one that ended or that they are not in", async () => {
    const ctx = world();
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0BOB"]) });
    expect(await call(myActiveHuddle, ctx, {})).toBeNull();
    await call(ingestEvent, ctx, { event_id: "Eh2", workspace: WS, event: edited(["U0BOB", "U0ALICE"]) });
    const found = await call(myActiveHuddle, ctx, {});
    expect(found).toEqual({ huddle_id: ctx.db._tables.slack_huddles[0]._id });
    await call(ingestEvent, ctx, { event_id: "Eh3", workspace: WS, event: edited([], true) });
    expect(await call(myActiveHuddle, ctx, {})).toBeNull();
  });

  test("announcing a recording ties it to the huddle and posts the notice once", async () => {
    const ctx = world();
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0BOB", "U0ALICE"]) });
    const huddle_id = ctx.db._tables.slack_huddles[0]._id;
    expect(await call(announceRecording, ctx, { transcript_id: "t-rec", huddle_id })).toEqual({ posted: true });
    expect(await call(announceRecording, ctx, { transcript_id: "t-rec", huddle_id })).toEqual({ posted: false });
    expect(scheduledNames(ctx).filter((n: string) => n === "slackHuddles:postHuddleNotice")).toHaveLength(1);
    const notice = ctx._scheduled.find((s: any) => s.name === "slackHuddles:postHuddleNotice");
    expect(notice.args.text).toBe("Codecast is recording this huddle for Alice.");
    expect((await ctx.db.get("t-rec")).slack_huddle_id).toBe(huddle_id);
    // Someone else's recording cannot be announced.
    await expect(call(announceRecording, ctx, { transcript_id: "t-bob", huddle_id })).rejects.toThrow(/Recording not found/);
  });

  test("the notice never shows an email: a person with no name is a teammate", async () => {
    const ctx = world();
    ctx.db._tables.users.find((u: any) => u._id === ALICE).name = undefined;
    ctx.db._tables.users.find((u: any) => u._id === ALICE).email = "alice@union.dev";
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0ALICE"]) });
    await call(announceRecording, ctx, { transcript_id: "t-rec", huddle_id: ctx.db._tables.slack_huddles[0]._id });
    expect(ctx._scheduled.find((s: any) => s.name === "slackHuddles:postHuddleNotice").args.text).toBe("Codecast is recording this huddle for a teammate.");
  });

  test("teammates in the huddle while it records may read the recording; later joiners and strangers may not", async () => {
    const ctx = world();
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0ALICE"]) });
    const huddle_id = ctx.db._tables.slack_huddles[0]._id;
    await call(announceRecording, ctx, { transcript_id: "t-rec", huddle_id });
    expect((await ctx.db.get("t-rec")).recorded_people ?? []).toEqual([]);
    // Bob joins while it records; a Slack person with no codecast account joins too.
    await call(ingestEvent, ctx, { event_id: "Eh2", workspace: WS, event: edited(["U0ALICE", "U0BOB", "U0STRANGER"]) });
    expect((await ctx.db.get("t-rec")).recorded_people).toEqual([BOB]);
    expect(await canReadRoomlessCall(ctx, BOB, await ctx.db.get("t-rec"))).toBe(true);
    // Once the recording stopped, a later joiner gains nothing.
    await ctx.db.patch("t-rec", { status: "ended", recorded_people: [] });
    await call(ingestEvent, ctx, { event_id: "Eh3", workspace: WS, event: edited(["U0ALICE", "U0BOB"]) });
    expect((await ctx.db.get("t-rec")).recorded_people).toEqual([]);
    expect(await canReadRoomlessCall(ctx, BOB, await ctx.db.get("t-rec"))).toBe(false);
  });

  test("a huddle that ended stays ended when an older edit arrives late", async () => {
    const ctx = world();
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: edited(["U0ALICE"]) });
    await call(ingestEvent, ctx, { event_id: "Eh2", workspace: WS, event: edited([], true) });
    await call(ingestEvent, ctx, { event_id: "Eh3", workspace: WS, event: edited(["U0ALICE", "U0BOB"]) });
    expect(await call(myActiveHuddle, ctx, {})).toBeNull();
    expect(ctx.db._tables.slack_huddles[0].participant_history).toEqual(["U0ALICE", "U0BOB"]);
  });

  test("a DM huddle, and a regulated team's huddle, cannot be told: the recorder asks instead", async () => {
    for (const setup of [
      (ctx: any) => ctx.db.patch(LINK, { kind: "dm" }),
      (ctx: any) => ctx.db.patch(TEAM, { policy: { regulated_data: true } }),
    ]) {
      const ctx = world();
      await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0ALICE"]) });
      const huddle_id = ctx.db._tables.slack_huddles[0]._id;
      expect(await call(myActiveHuddle, ctx, {})).not.toBeNull();
      await setup(ctx);
      expect(await call(myActiveHuddle, ctx, {})).toBeNull();
      expect(await call(noticeTarget, ctx, { huddle_id })).toBeNull();
    }
  });

  test("the person recording can see whether the notice posted", async () => {
    const ctx = world();
    await call(ingestEvent, ctx, { event_id: "Eh1", workspace: WS, event: huddleEvent(["U0ALICE"]) });
    const huddle_id = ctx.db._tables.slack_huddles[0]._id;
    expect(await call(recordingNoticeState, ctx, { transcript_id: "t-rec" })).toBeNull();
    await call(announceRecording, ctx, { transcript_id: "t-rec", huddle_id });
    expect(await call(recordingNoticeState, ctx, { transcript_id: "t-rec" })).toBe("pending");
    await call(noteNotice, ctx, { huddle_id, transcript_id: "t-rec", ok: false });
    expect(await call(recordingNoticeState, ctx, { transcript_id: "t-rec" })).toBe("failed");
    await call(noteNotice, ctx, { huddle_id, transcript_id: "t-rec", ok: true });
    expect(await call(recordingNoticeState, ctx, { transcript_id: "t-rec" })).toBe("posted");
  });
});
