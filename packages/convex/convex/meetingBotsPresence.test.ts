// A meeting bot and the people in its meeting (meetingBotsPresence.ts): it
// tells the meeting's chat once that it records and for whom, and a bot the
// calendar sent leaves when another vendor's notetaker is already in.
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { anyApi } from "convex/server";
import { RECALL_REALTIME_PATH, RECALL_STATUS_PATH } from "./lib/recall";
import { BOT, SECRET, cancelLeftoverJobs, post, requestedRow, seed, sentBot, status } from "./meetingBots.testkit";

setDefaultTimeout(60_000);
afterEach(cancelLeftoverJobs);

const api = anyApi as any;

beforeAll(() => {
  process.env.RECALL_VERIFICATION_SECRET = SECRET;
});

describe("another notetaker in the meeting", () => {
  const join = (meetId: string, name: string) => ({
    event: "participant_events.join",
    data: { data: { participant: { id: 9, name, is_host: false } }, bot: { id: BOT, metadata: { meet_id: meetId } } },
  });
  const removals = (t: any) => t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((x: any) => x.name.includes("removeBot")));

  async function calendarBot() {
    const s = await seed();
    const id = await requestedRow(s.t, s.team, s.ana, { meet_id: "meet-cal", bot_id: BOT, status: "joining", calendar_event_id: "ev-1" });
    const read = () => s.t.run(async (ctx: any) => await ctx.db.get(id));
    return { ...s, id, read };
  }

  test("a calendar bot that finds another notetaker already in leaves, and its call ends", async () => {
    const { t, read } = await calendarBot();
    await post(t, RECALL_STATUS_PATH, status("meet-cal", "bot.in_call_recording"));
    await post(t, RECALL_REALTIME_PATH, join("meet-cal", "Dana"));
    expect((await read()).status).toBe("recording");
    await post(t, RECALL_REALTIME_PATH, join("meet-cal", "Fireflies.ai Notetaker"));
    const bot = await read();
    expect(bot.status).toBe("ended");
    expect(bot.status_words).toContain("Fireflies.ai Notetaker");
    expect((await removals(t)).length).toBe(1);
    const call = await t.run(async (ctx: any) => await ctx.db.get(bot.transcript_id));
    expect(call.status).toBe("ended");
    // Recall's own end after the leave keeps our reason.
    await post(t, RECALL_STATUS_PATH, status("meet-cal", "bot.call_ended", "bot_received_leave_call"));
    expect((await read()).status_words).toContain("another notetaker");
  });

  test("a notetaker that turns up well after the call began finds codecast taking notes, and the bot stays", async () => {
    const { t, read } = await calendarBot();
    await post(t, RECALL_STATUS_PATH, status("meet-cal", "bot.in_call_recording"));
    const callId = (await read()).transcript_id;
    await t.run(async (ctx: any) => await ctx.db.patch(callId, { started_at: Date.now() - 20 * 60_000 }));
    await post(t, RECALL_REALTIME_PATH, join("meet-cal", "Otter.ai"));
    expect((await read()).status).toBe("recording");
    expect((await removals(t)).length).toBe(0);
  });

  test("a bot a person sent by hand stays with another notetaker in, and our own bot's name is no notetaker", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_REALTIME_PATH, join(row.meet_id, "Fathom Notetaker"));
    expect((await as(String(ana)).query(api.meetingBots.listMine, {}))[0].status).toBe("joining");
    const cal = await calendarBot();
    await post(cal.t, RECALL_REALTIME_PATH, join("meet-cal", "Codecast Notetaker"));
    expect((await cal.read()).status).toBe("joining");
  });
});

describe("telling the meeting it is recorded", () => {
  const announces = (t: any) => t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((x: any) => x.name.includes("announce")));

  async function withChat<T>(status: number, fn: (sent: any[]) => Promise<T>): Promise<any[]> {
    const sent: any[] = [];
    const realFetch = globalThis.fetch;
    process.env.RECALL_API_KEY = "test-key";
    globalThis.fetch = (async (url: string, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response("{}", { status });
    }) as any;
    try {
      await fn(sent);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RECALL_API_KEY;
    }
    return sent;
  }

  test("the bot says once, on its first in-call status, that it records the meeting and for whom", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_waiting_room"));
    expect((await announces(t)).length).toBe(0);
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_not_recording"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    expect((await announces(t)).length).toBe(1);
    const id = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0]._id;
    const sent = await withChat(200, () => t.action((anyApi as any).meetingBotsPresence.announce, { id }));
    expect(sent).toEqual([{
      url: `https://us-west-2.recall.ai/api/v1/bot/${BOT}/send_chat_message/`,
      body: { to: "everyone", message: "Codecast Notetaker is recording and transcribing this meeting for Ana. It leaves if removed." },
    }]);
    // The notice coming back through the meeting's chat is the bot's own line.
    await post(t, RECALL_REALTIME_PATH, { event: "participant_events.chat_message", data: { data: { participant: { id: 2, name: "Codecast Notetaker" }, data: { text: sent[0].body.message, to: "everyone" } }, bot: { id: BOT, metadata: { meet_id: row.meet_id } } } });
    expect((await t.run(async (ctx: any) => await ctx.db.query("call_chat_messages").collect())).length).toBe(0);
  });

  test("a failed notice is asked again a few times; a platform with no bot chat sends nothing", async () => {
    const { t, as, ana, team } = await seed();
    await sentBot(t, as, String(ana));
    const id = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0]._id;
    await withChat(500, () => t.action((anyApi as any).meetingBotsPresence.announce, { id }));
    expect((await announces(t)).map((f: any) => f.args[0].attempt)).toEqual([1]);
    await withChat(500, () => t.action((anyApi as any).meetingBotsPresence.announce, { id, attempt: 2 }));
    expect((await announces(t)).length).toBe(1);
    const webex = await requestedRow(t, team, ana, { meet_id: "meet-webex", bot_id: "bot_webex", status: "joining", platform: "webex", meeting_url: "https://acme.webex.com/meet/ana" });
    const sent = await withChat(200, () => t.action((anyApi as any).meetingBotsPresence.announce, { id: webex }));
    expect(sent).toEqual([]);
  });
});
