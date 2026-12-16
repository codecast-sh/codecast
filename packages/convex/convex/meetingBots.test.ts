// A meeting bot's life, end to end through the real webhook routes: a link is
// checked before a bot is paid for, Recall's signed status and transcript
// events turn the bot's meeting into a call owned by its sender, a teammate
// Recall matched by email reads it, a retried line is written once, an
// unsigned request is refused, and the end of the meeting ends the call.
import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { RECALL_REALTIME_PATH, RECALL_STATUS_PATH, recallSignature } from "./lib/recall";
import { MEETING_BOTS_PER_TEAM_PER_DAY, MEETING_BOTS_PER_USER_PER_DAY } from "@codecast/shared/contracts/meetingLinks";

setDefaultTimeout(60_000);

const api = anyApi as any;
const SECRET = "whsec_" + btoa("meeting-bots-test-key-0123456789");
const BOT = "bot_abc";

beforeAll(() => {
  process.env.RECALL_VERIFICATION_SECRET = SECRET;
});

const backends: any[] = [];
afterEach(async () => {
  backends.splice(0);
});

async function seed() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x", features: { calls: true } } as any);
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "y", features: { calls: true } } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.test", active_team_id: team } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", email: "ben@acme.test" } as any);
    const cat = await ctx.db.insert("users", { name: "Cat", email: "cat@other.test" } as any);
    for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
    await ctx.db.insert("team_memberships", { user_id: cat, team_id: other, role: "member", joined_at: now } as any);
    return { team, ana, ben, cat };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  return { t, ...ids, as };
}

let msg = 0;
async function post(t: any, path: string, payload: unknown, opts: { sign?: boolean } = {}) {
  const body = JSON.stringify(payload);
  const id = `msg_${++msg}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.sign !== false) {
    headers["webhook-id"] = id;
    headers["webhook-timestamp"] = ts;
    headers["webhook-signature"] = `v1,${await recallSignature(SECRET, id, ts, body)}`;
  }
  return await t.fetch(path, { method: "POST", headers, body });
}

const status = (meetId: string, event: string, sub_code: string | null = null) => ({
  event,
  data: { data: { code: event.slice(4), sub_code, updated_at: new Date().toISOString() }, bot: { id: BOT, metadata: { meet_id: meetId } } },
});

const line = (meetId: string, who: { id: number; name: string; email?: string }, words: Array<[string, number]>) => ({
  event: "transcript.data",
  data: {
    data: {
      words: words.map(([text, at]) => ({ text, start_timestamp: { relative: at }, end_timestamp: { relative: at + 0.3 } })),
      participant: { id: who.id, name: who.name, is_host: false, platform: "desktop", extra_data: null, email: who.email ?? null },
    },
    bot: { id: BOT, metadata: { meet_id: meetId } },
  },
});

async function sentBot(t: any, as: any, ana: string) {
  const row = await as(ana).mutation(api.meetingBots.send, { meeting_url: "https://meet.google.com/abc-defg-hij" });
  // Recall's create answered: the row knows its bot.
  await t.mutation((anyApi as any).meetingBots.recordCreate, { id: row._id, bot_id: BOT });
  return row;
}

describe("sending a bot", () => {
  test("a link no bot can join is refused before anything is paid for", async () => {
    const { as, ana } = await seed();
    await expect(as(String(ana)).mutation(api.meetingBots.send, { meeting_url: "https://example.com/x" })).rejects.toThrow(/Zoom/);
  });

  test("the same meeting asked for twice while its bot is going is one bot", async () => {
    const { as, ana } = await seed();
    const a = await as(String(ana)).mutation(api.meetingBots.send, { meeting_url: "meet.google.com/abc-defg-hij" });
    const b = await as(String(ana)).mutation(api.meetingBots.send, { meeting_url: "https://meet.google.com/abc-defg-hij" });
    expect(b.meet_id).toBe(a.meet_id);
    expect(a.status).toBe("requested");
    expect(a.platform_name).toBe("Google Meet");
    const mine = await as(String(ana)).query(api.meetingBots.listMine, {});
    expect(mine.length).toBe(1);
  });
});

describe("Recall events", () => {
  test("an unsigned or forged request is refused and changes nothing", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    const res = await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"), { sign: false });
    expect(res.status).toBe(401);
    const after = await as(String(ana)).query(api.meetingBots.listMine, {});
    expect(after[0].status).toBe("joining");
    expect(after[0].transcript_id).toBeNull();
  });

  test("the meeting becomes the sender's call, lines land by speaker, and the end ends it", async () => {
    const { t, as, ana, ben, cat } = await seed();
    const row = await sentBot(t, as, String(ana));

    expect((await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_waiting_room"))).status).toBe(200);
    expect((await as(String(ana)).query(api.meetingBots.listMine, {}))[0].status).toBe("waiting_room");

    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(bot.status).toBe("recording");
    expect(bot.transcript_id).not.toBeNull();

    // A guest the meeting named, and a teammate Recall matched by email.
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 7, name: "Dana from Acme" }, [["Can", 3], ["we", 3.2], ["ship", 3.4], ["Friday?", 3.6]]));
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 8, name: "Ben P", email: "ben@acme.test" }, [["Yes", 5]]));
    // Recall retries a delivery it did not see answered: written once.
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 8, name: "Ben P", email: "ben@acme.test" }, [["Yes", 5]]));

    const call = await t.run(async (ctx: any) => {
      const tr = await ctx.db.get(bot.transcript_id);
      const segs = await ctx.db.query("transcript_segments").withIndex("by_transcript_seq", (q: any) => q.eq("transcript_id", tr._id)).collect();
      return { tr, segs };
    });
    expect(call.tr.room_key).toBe(`meet:${row.meet_id}`);
    expect(String(call.tr.started_by)).toBe(String(ana));
    expect(call.tr.status).toBe("live");
    expect(call.segs.map((s: any) => [s.speaker_name, s.text, s.t0])).toEqual([
      ["Dana from Acme", "Can we ship Friday?", 3000],
      ["Ben", "Yes", 5000],
    ]);
    expect(call.segs[0].speaker_id).toBe(`recall:${BOT}:7`);
    expect(call.segs[1].speaker_id).toBe(String(ben));

    // The sender and the matched teammate read it; someone on another team does not.
    expect(await as(String(ana)).query(api.transcripts.webGetCall, { transcript_id: bot.transcript_id })).not.toBeNull();
    expect(await as(String(ben)).query(api.transcripts.webGetCall, { transcript_id: bot.transcript_id })).not.toBeNull();
    expect(await as(String(cat)).query(api.transcripts.webGetCall, { transcript_id: bot.transcript_id })).toBeNull();

    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.call_ended", "call_ended_by_host"));
    const ended = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(ended.status).toBe("ended");
    expect(ended.status_words).toBe("The host ended the meeting.");
    const tr = await t.run(async (ctx: any) => await ctx.db.get(bot.transcript_id));
    expect(tr.status).toBe("ended");

    // bot.done after the end changes nothing.
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.done"));
    expect((await as(String(ana)).query(api.meetingBots.listMine, {}))[0].status).toBe("ended");
  });

  test("a line that arrives before the recording status still begins the call", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 1, name: "Ana" }, [["Hello", 1]]));
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(bot.transcript_id).not.toBeNull();
  });

  test("removing the bot ends its call and no later event revives it", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    const out = await as(String(ana)).mutation(api.meetingBots.cancel, { meet_id: row.meet_id });
    expect(out.status).toBe("cancelled");
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    const tr = await t.run(async (ctx: any) => await ctx.db.get(out.transcript_id));
    expect(tr.status).toBe("ended");
    expect((await as(String(ana)).query(api.meetingBots.listMine, {}))[0].status).toBe("cancelled");
  });

  test("a meeting key is no room: nobody can join, ring or knock into it", async () => {
    const { t, as, ana, ben } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await expect(as(String(ben)).mutation(api.calls.joinRoom, { room_key: `meet:${row.meet_id}` })).rejects.toThrow();
    await expect(as(String(ana)).mutation(api.calls.joinRoom, { room_key: `meet:${row.meet_id}` })).rejects.toThrow();
  });
});

test("a send carries the web's client key back, and a second send to the open bot takes the newer key", async () => {
  const { as, ana } = await seed();
  const url = "https://meet.google.com/abc-defg-hij";
  const first = await as(ana).mutation(api.meetingBots.send, { meeting_url: url, client_key: "k1" });
  expect(first.client_key).toBe("k1");
  const again = await as(ana).mutation(api.meetingBots.send, { meeting_url: url, client_key: "k2" });
  expect(again.meet_id).toBe(first.meet_id);
  expect(again.client_key).toBe("k2");
  const mine = await as(ana).query(api.meetingBots.listMine, {});
  expect(mine.map((b: any) => b.client_key)).toEqual(["k2"]);
});

const chat = (meetId: string, who: { id: number; name: string; email?: string }, text: string, to = "everyone") => ({
  event: "participant_events.chat_message",
  data: {
    data: {
      participant: { id: who.id, name: who.name, is_host: false, platform: "desktop", extra_data: null, email: who.email ?? null },
      timestamp: { absolute: new Date().toISOString(), relative: 10 },
      data: { text, to },
    },
    bot: { id: BOT, metadata: { meet_id: meetId } },
  },
});

describe("the meeting's chat", () => {
  test("a line in the meeting's chat joins the call's chat under the meeting's name; the bot's echo and DMs to it do not", async () => {
    const { t, as, ana, ben } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await post(t, RECALL_REALTIME_PATH, chat(row.meet_id, { id: 7, name: "Dana from Acme" }, "Can you send the deck?"));
    await post(t, RECALL_REALTIME_PATH, chat(row.meet_id, { id: 8, name: "Ben P", email: "ben@acme.test" }, "On it"));
    await post(t, RECALL_REALTIME_PATH, chat(row.meet_id, { id: 1, name: "Codecast Notetaker" }, "an echo of our own"));
    await post(t, RECALL_REALTIME_PATH, chat(row.meet_id, { id: 7, name: "Dana from Acme" }, "just to the bot", "1"));

    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    const call = await t.run(async (ctx: any) => await ctx.db.get(bot.transcript_id));
    const rows = await as(String(ana)).query(api.callChat.list, { room_key: call.room_key, transcript_id: call._id });
    expect(rows.map((r: any) => [r.user_name, r.text, r.mine])).toEqual([
      ["Dana from Acme", "Can you send the deck?", false],
      ["Ben", "On it", false],
    ]);
    // A teammate the bot heard reads the chat; nobody else can list a meeting's chat.
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 8, name: "Ben P", email: "ben@acme.test" }, [["Sure", 4]]));
    expect((await as(String(ben)).query(api.callChat.list, { room_key: call.room_key, transcript_id: call._id }))?.length).toBe(2);
    expect(await as(String(ben)).query(api.callChat.list, { room_key: call.room_key })).toBeNull();
  });

  test("an agent's reply goes into the meeting's chat as plain text within the platform's limit", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    const sent: any[] = [];
    const realFetch = globalThis.fetch;
    process.env.RECALL_API_KEY = "test-key";
    globalThis.fetch = (async (url: string, init: any) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response("{}", { status: 200 });
    }) as any;
    try {
      await t.action((anyApi as any).meetingBots.sayInMeeting, {
        transcript_id: bot.transcript_id,
        texts: ["Here is **the deck**: [link](https://x.test/deck)", "x ".repeat(400)],
      });
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RECALL_API_KEY;
    }
    expect(sent.map((s) => s.url)).toEqual([
      `https://us-west-2.recall.ai/api/v1/bot/${BOT}/send_chat_message/`,
      `https://us-west-2.recall.ai/api/v1/bot/${BOT}/send_chat_message/`,
    ]);
    expect(sent[0].body).toEqual({ to: "everyone", message: "Here is the deck: link (https://x.test/deck)" });
    // Google Meet takes 500 characters a message.
    expect(sent[1].body.message.length).toBeLessThanOrEqual(500);
    expect(sent[1].body.message.endsWith("…")).toBe(true);
  });
});

describe("the meeting's video", () => {
  const SIZE = 9 * 1024 * 1024; // two 8 MB parts
  function fakeServices(opts: { processing?: boolean } = {}) {
    const calls: string[] = [];
    const parts: number[] = [];
    const source = new Uint8Array(SIZE);
    const fetchFn = async (input: any, init: any = {}) => {
      const url = String(input);
      const method = (init.method ?? "GET").toUpperCase();
      // The bot's recording notice, sent when it came in; not the video's.
      if (url.endsWith("/send_chat_message/")) return new Response("{}", { status: 200 });
      if (url.startsWith("https://us-west-2.recall.ai/api/v1/bot/")) {
        calls.push("recall:get");
        return new Response(JSON.stringify({
          recordings: [{
            id: "rec_1",
            started_at: "2026-11-14T11:37:38Z",
            completed_at: "2026-11-14T11:47:38Z",
            media_shortcuts: { video_mixed: opts.processing
              ? { status: { code: "processing" }, data: { download_url: null } }
              : { status: { code: "done" }, data: { download_url: "https://media.recall.test/v.mp4" } } },
          }],
        }), { status: 200 });
      }
      if (url.startsWith("https://media.recall.test/")) {
        const [a, b] = String(init.headers?.Range ?? "").replace("bytes=", "").split("-").map(Number);
        return new Response(source.slice(a, b + 1), { status: 206, headers: { "content-range": `bytes ${a}-${b}/${SIZE}` } });
      }
      if (url.startsWith("https://r2.test/")) {
        const q = new URL(url).searchParams;
        if (method === "POST" && q.has("uploads")) { calls.push("r2:create"); return new Response("<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>"); }
        if (method === "PUT") { parts.push((init.body as ArrayBuffer).byteLength); return new Response("", { headers: { etag: `"e${q.get("partNumber")}"` } }); }
        if (method === "POST") { calls.push("r2:complete"); return new Response("<CompleteMultipartUploadResult/>"); }
      }
      return new Response("unexpected", { status: 500 });
    };
    return { calls, parts, fetchFn };
  }

  async function withServices<T>(fetchFn: any, run: () => Promise<T>): Promise<T> {
    const real = globalThis.fetch;
    const env = { RECALL_API_KEY: "k", R2_ENDPOINT: "https://r2.test", CALL_REC_R2_BUCKET: "recs", CALL_REC_R2_ACCESS_KEY_ID: "a", CALL_REC_R2_SECRET_ACCESS_KEY: "s" };
    Object.assign(process.env, env);
    globalThis.fetch = fetchFn;
    try { return await run(); } finally {
      globalThis.fetch = real;
      for (const k of Object.keys(env)) delete (process.env as any)[k];
    }
  }

  /** The bot finishes with fake services in place; the copy that bot.done
   *  schedules runs on its own, and this waits for it to settle. */
  async function doneBot(fetchFn: any) {
    const s = await seed();
    return await withServices(fetchFn, async () => {
      const row = await sentBot(s.t, s.as, String(s.ana));
      await post(s.t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
      await post(s.t, RECALL_STATUS_PATH, status(row.meet_id, "bot.call_ended"));
      await post(s.t, RECALL_STATUS_PATH, status(row.meet_id, "bot.done"));
      const read = () => s.t.run(async (ctx: any) => await ctx.db.query("meeting_bots").first());
      for (let i = 0; i < 100; i++) {
        const b = await read();
        if (b.video_status !== "saving" || (b.video_attempts ?? 0) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await s.t.finishInProgressScheduledFunctions();
      return { ...s, botRow: await read() };
    });
  }

  test("once the bot is done its video is copied part by part and filed as the call's video", async () => {
    const svc = fakeServices();
    const { t, botRow } = await doneBot(svc.fetchFn);
    expect(svc.parts).toEqual([8 * 1024 * 1024, 1024 * 1024]);
    expect(svc.calls).toEqual(["recall:get", "r2:create", "r2:complete"]);
    const out = await t.run(async (ctx: any) => ({
      call: await ctx.db.get(botRow.transcript_id),
      recs: await ctx.db.query("call_recordings").collect(),
    }));
    expect(botRow.video_status).toBe("saved");
    expect(out.call.video_runs).toBe(1);
    expect(out.recs).toHaveLength(1);
    expect(out.recs[0]).toMatchObject({ kind: "composite", status: "ready", size_bytes: SIZE, duration_ms: 600_000 });
    expect(out.recs[0].r2_key).toBe(`calls/${botRow.transcript_id}/${Date.parse("2026-11-14T11:37:38Z")}-composite.mp4`);
  });

  test("a video Recall is still processing is looked at again, not given up on", async () => {
    const svc = fakeServices({ processing: true });
    const { botRow } = await doneBot(svc.fetchFn);
    expect(botRow.video_status).toBe("saving");
    expect(botRow.video_attempts).toBe(1);
    expect(svc.parts).toEqual([]);
  });
});

// ── Spend ───────────────────────────────────────────────────────────────────

const MEET = "https://meet.google.com/abc-defg-hij";

/** `n` bots already sent today by `user`, as rows (no create runs). */
async function sentToday(t: any, team: any, user: any, n: number, extra: Record<string, unknown> = {}) {
  await t.run(async (ctx: any) => {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      await ctx.db.insert("meeting_bots", {
        meet_id: `old-${String(user)}-${i}-${Math.random()}`, user_id: user, team_id: team,
        meeting_url: `https://meet.google.com/old-${i}`, platform: "google_meet", status: "ended",
        attempts: 0, created_at: now - 60_000, updated_at: now - 60_000, ...extra,
      });
    }
  });
}

describe("what a bot may cost", () => {
  test("a person past the day's bots is refused, and a bot that failed does not count", async () => {
    const { t, as, ana, team } = await seed();
    await sentToday(t, team, ana, MEETING_BOTS_PER_USER_PER_DAY - 1);
    await sentToday(t, team, ana, 3, { status: "failed" });
    // Yesterday's bots are spent and forgotten.
    await sentToday(t, team, ana, 5, { created_at: Date.now() - 25 * 60 * 60_000 });
    await as(String(ana)).mutation(api.meetingBots.send, { meeting_url: MEET });
    await expect(as(String(ana)).mutation(api.meetingBots.send, { meeting_url: "https://meet.google.com/xyz-abcd-efg" }))
      .rejects.toThrow(/20 meeting bots in the last day/);
    // Asking again for the bot already going costs nothing and is not refused.
    const again = await as(String(ana)).mutation(api.meetingBots.send, { meeting_url: MEET });
    expect(again.status).toBe("requested");
  });

  test("a team past the day's bots is refused for every member", async () => {
    const { t, as, ana, ben, team } = await seed();
    await sentToday(t, team, ben, MEETING_BOTS_PER_TEAM_PER_DAY);
    await expect(as(String(ana)).mutation(api.meetingBots.send, { meeting_url: MEET })).rejects.toThrow(/Your team has sent 100/);
  });

  test("a bot scheduled more than three days out is refused", async () => {
    const { as, ana } = await seed();
    await expect(as(String(ana)).mutation(api.meetingBots.send, { meeting_url: MEET, join_at: Date.now() + 4 * 24 * 60 * 60_000 }))
      .rejects.toThrow(/at most 3 days ahead/);
    const ok = await as(String(ana)).mutation(api.meetingBots.send, { meeting_url: MEET, join_at: Date.now() + 2 * 24 * 60 * 60_000 });
    expect(ok.join_at).toBeGreaterThan(Date.now());
  });

  test("the calendar is held to the same caps: a wanted meeting past them gets no bot", async () => {
    const { t, as, ana, team } = await seed();
    await sentToday(t, team, ana, MEETING_BOTS_PER_USER_PER_DAY);
    const now = Date.now();
    const id = await t.run(async (ctx: any) => await ctx.db.insert("meeting_calendar_events", {
      user_id: ana, event_id: "ev1", title: "Standup", starts_at: now + 60 * 60_000, ends_at: now + 90 * 60_000,
      meeting_url: MEET, platform: "google_meet", updated_at: now,
    }));
    await as(String(ana)).mutation(api.meetingCalendar.setMeetingChoice, { id, choice: "on" });
    const out = await t.run(async (ctx: any) => ({
      event: await ctx.db.get(id),
      live: (await ctx.db.query("meeting_bots").collect()).filter((b: any) => b.status !== "ended"),
    }));
    expect(out.live).toHaveLength(0);
    expect(out.event.meet_id).toBeUndefined();
    expect(out.event.choice).toBe("on");
  });
});

// ── One bot per create ──────────────────────────────────────────────────────

type RecallCall = { method: string; path: string; key: string | null };

/** Recall's API as a list of answers by method and path prefix; every call is logged. */
function fakeRecall(answer: (c: RecallCall) => Response) {
  const calls: RecallCall[] = [];
  const fetchFn = async (input: any, init: any = {}) => {
    const u = new URL(String(input));
    // The bot's recording notice is its own path, tested on its own.
    if (u.pathname.endsWith("/send_chat_message/")) return new Response("{}", { status: 200 });
    const c = { method: (init.method ?? "GET").toUpperCase(), path: u.pathname + u.search, key: init.headers?.["Idempotency-Key"] ?? null };
    calls.push(c);
    return answer(c);
  };
  return { calls, fetchFn };
}

async function withRecall<T>(fetchFn: any, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  process.env.RECALL_API_KEY = "k";
  process.env.CONVEX_SITE_URL = "https://site.test";
  globalThis.fetch = fetchFn;
  try { return await run(); } finally {
    globalThis.fetch = real;
    delete process.env.RECALL_API_KEY;
    delete process.env.CONVEX_SITE_URL;
  }
}

async function requestedRow(t: any, team: any, user: any, extra: Record<string, unknown> = {}) {
  return await t.run(async (ctx: any) => {
    const now = Date.now();
    return await ctx.db.insert("meeting_bots", {
      meet_id: "meet-1", user_id: user, team_id: team, meeting_url: MEET, platform: "google_meet",
      status: "requested", attempts: 0, created_at: now, updated_at: now, ...extra,
    });
  });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const retries = (t: any) => t.run(async (ctx: any) =>
  (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("createBot") && f.state.kind === "pending"));

describe("creating a bot once", () => {
  test("a create carries the row's meet_id as its idempotency key", async () => {
    const { t, ana, team } = await seed();
    const id = await requestedRow(t, team, ana);
    const r = fakeRecall(() => json({ id: "bot_1" }, 201));
    await withRecall(r.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id }));
    expect(r.calls).toEqual([{ method: "POST", path: "/api/v1/bot/", key: "meet-1" }]);
    const row = await t.run(async (ctx: any) => await ctx.db.get(id));
    expect(row).toMatchObject({ bot_id: "bot_1", status: "joining" });
  });

  test("a 500 after Recall made the bot adopts that bot instead of sending a second", async () => {
    const { t, ana, team } = await seed();
    const id = await requestedRow(t, team, ana);
    const r = fakeRecall((c) => c.method === "POST" ? new Response("boom", { status: 500 }) : json({ results: [{ id: "bot_made", metadata: { meet_id: "meet-1" } }, { id: "someone_elses", metadata: { meet_id: "other" } }], next: null }));
    await withRecall(r.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id }));
    // Another meeting's bot in the list is neither adopted nor taken out.
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /api/v1/bot/", "GET /api/v1/bot/?metadata__meet_id=meet-1"]);
    const row = await t.run(async (ctx: any) => await ctx.db.get(id));
    expect(row).toMatchObject({ bot_id: "bot_made", status: "joining" });
    expect(await retries(t)).toHaveLength(0);
  });

  test("a 500 that made nothing retries under a fresh key, since Recall keeps the 500 as the old key's answer", async () => {
    const { t, ana, team } = await seed();
    const id = await requestedRow(t, team, ana);
    const r = fakeRecall((c) => c.method === "POST" ? new Response("boom", { status: 500 }) : json({ results: [] }));
    await withRecall(r.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id }));
    const [next] = await retries(t);
    expect(next.args[0]).toMatchObject({ key_gen: 1 });
    const row = await t.run(async (ctx: any) => await ctx.db.get(id));
    expect(row).toMatchObject({ status: "requested", attempts: 1 });
    const r2 = fakeRecall(() => json({ id: "bot_2" }, 201));
    await withRecall(r2.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id, key_gen: 1 }));
    expect(r2.calls[0].key).toBe("meet-1:1");
  });

  test("a gateway timeout keeps the key, so the retry gets the first request's bot; a 507 is not looked for", async () => {
    const { t, ana, team } = await seed();
    const id = await requestedRow(t, team, ana);
    const r = fakeRecall((c) => c.method === "POST" ? new Response("", { status: 504 }) : json({ results: [] }));
    await withRecall(r.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id }));
    const [next] = await retries(t);
    expect(next.args[0].key_gen ?? 0).toBe(0);

    const s2 = await seed();
    const id2 = await requestedRow(s2.t, s2.team, s2.ana);
    const r507 = fakeRecall(() => new Response("no warm bots", { status: 507 }));
    await withRecall(r507.fetchFn, () => s2.t.action(anyApi.meetingBots.createBot, { id: id2 }));
    expect(r507.calls.map((c) => c.method)).toEqual(["POST"]);
    expect(await retries(s2.t)).toHaveLength(1);
  });

  test("a list that cannot be read keeps the key: nothing proves the 500 made no bot", async () => {
    const { t, ana, team } = await seed();
    const id = await requestedRow(t, team, ana);
    const r = fakeRecall(() => new Response("down", { status: 500 }));
    await withRecall(r.fetchFn, () => t.action(anyApi.meetingBots.createBot, { id }));
    const [next] = await retries(t);
    expect(next.args[0].key_gen ?? 0).toBe(0);
  });
});

// ── Recovery after missed webhooks ─────────────────────────────────────────

describe("recovery after missed webhooks", () => {
  const HOUR = 60 * 60_000;

  /** A bot whose call began, then whose webhooks stopped `quietMs` ago. */
  async function frozenBot(quietMs: number) {
    const s = await seed();
    const id = await requestedRow(s.t, s.team, s.ana, { meet_id: "meet-frozen", bot_id: BOT, status: "joining" });
    await post(s.t, RECALL_STATUS_PATH, status("meet-frozen", "bot.in_call_recording"));
    const then = Date.now() - quietMs;
    const transcriptId = await s.t.run(async (ctx: any) => {
      const b = await ctx.db.get(id);
      await ctx.db.patch(id, { updated_at: then });
      await ctx.db.patch(b.transcript_id, { last_beat: then, started_at: then - 60 * 60_000 });
      return b.transcript_id;
    });
    const read = () => s.t.run(async (ctx: any) => ({ bot: await ctx.db.get(id), call: await ctx.db.get(transcriptId) }));
    return { ...s, id, read, then };
  }

  const changes = (...c: Array<[string, number, string?]>) => ({
    id: BOT,
    status_changes: c.map(([code, at, sub_code]) => ({ code, sub_code: sub_code ?? null, created_at: new Date(at).toISOString() })),
  });

  test("a bot Recall says has ended ends, and its call ends when the meeting did", async () => {
    const f = await frozenBot(3 * HOUR);
    const endedAt = f.then + 5 * 60_000;
    const r = fakeRecall(() => json(changes(["in_call_recording", f.then - HOUR], ["call_ended", endedAt, "timeout_exceeded_everyone_left"], ["done", endedAt + 60_000])));
    const out = await withRecall(r.fetchFn, () => f.t.action(anyApi.meetingBotsSweep.sweep, {}));
    expect(out).toEqual({ read: 1 });
    expect(r.calls[0]).toMatchObject({ method: "GET", path: `/api/v1/bot/${BOT}/` });
    const { bot, call } = await f.read();
    expect(bot).toMatchObject({ status: "ended", status_words: "Everyone left the meeting.", video_status: "saving" });
    expect(call.status).toBe("ended");
    expect(call.ended_at).toBe(endedAt);
  });

  test("a bot Recall no longer has ends at its call's last beat", async () => {
    const f = await frozenBot(20 * 60_000);
    const r = fakeRecall(() => new Response("not found", { status: 404 }));
    await withRecall(r.fetchFn, () => f.t.action(anyApi.meetingBotsSweep.sweep, {}));
    const { bot, call } = await f.read();
    expect(bot.status).toBe("ended");
    expect(call.status).toBe("ended");
    expect(call.ended_at).toBe(f.then);
  });

  test("Recall unreachable: a recent call is left alone and not read again this interval; a stale one ends", async () => {
    const fresh = await frozenBot(20 * 60_000);
    const down = fakeRecall(() => new Response("down", { status: 502 }));
    await withRecall(down.fetchFn, () => fresh.t.action(anyApi.meetingBotsSweep.sweep, {}));
    expect((await fresh.read()).bot.status).toBe("recording");
    expect((await fresh.read()).call.status).toBe("live");
    const again = await withRecall(down.fetchFn, () => fresh.t.action(anyApi.meetingBotsSweep.sweep, {}));
    expect(again).toEqual({ read: 0 });

    const stale = await frozenBot(3 * HOUR);
    await withRecall(down.fetchFn, () => stale.t.action(anyApi.meetingBotsSweep.sweep, {}));
    const { bot, call } = await stale.read();
    expect(bot.status).toBe("ended");
    expect(call.ended_at).toBe(stale.then);
  });

  test("a calendar bot whose time came but is still `ready` at Recall is left to join, however long ago it was booked", async () => {
    const s = await seed();
    const now = Date.now();
    const id = await requestedRow(s.t, s.team, s.ana, {
      meet_id: "meet-sched", bot_id: BOT, status: "scheduled", join_at: now - 11 * 60_000, updated_at: now - 20 * HOUR,
    });
    const r = fakeRecall(() => json(changes(["ready", now - 20 * HOUR])));
    expect(await withRecall(r.fetchFn, () => s.t.action(anyApi.meetingBotsSweep.sweep, {}))).toEqual({ read: 1 });
    const row = await s.t.run(async (ctx: any) => await ctx.db.get(id));
    expect(row.status).toBe("scheduled");
    expect(row.checked_at).toBeGreaterThan(now - 1);
  });

  test("Recall unreachable when a calendar bot comes due: the bot is due, not silent, so its recording still begins the call", async () => {
    const s = await seed();
    const now = Date.now();
    const id = await requestedRow(s.t, s.team, s.ana, {
      meet_id: "meet-due", bot_id: BOT, status: "scheduled", join_at: now - 11 * 60_000, updated_at: now - 20 * HOUR,
    });
    const down = fakeRecall(() => new Response("bad gateway", { status: 502 }));
    expect(await withRecall(down.fetchFn, () => s.t.action(anyApi.meetingBotsSweep.sweep, {}))).toEqual({ read: 1 });
    expect((await s.t.run(async (ctx: any) => await ctx.db.get(id))).status).toBe("scheduled");
    await post(s.t, RECALL_STATUS_PATH, status("meet-due", "bot.in_call_recording"));
    const row = await s.t.run(async (ctx: any) => await ctx.db.get(id));
    expect(row.status).toBe("recording");
    expect(row.transcript_id).toBeDefined();
  });

  test("a bot given up on while Recall was unreachable is taken out, so it cannot bill unseen", async () => {
    const f = await frozenBot(3 * HOUR);
    const down = fakeRecall(() => new Response("down", { status: 502 }));
    await withRecall(down.fetchFn, () => f.t.action(anyApi.meetingBotsSweep.sweep, {}));
    const pending = await f.t.run(async (ctx: any) =>
      (await ctx.db.system.query("_scheduled_functions").collect()).filter((x: any) => x.name.includes("removeBot")));
    expect(pending.map((x: any) => x.args[0])).toEqual([{ bot_id: BOT }]);
  });

  test("bots not yet due never take the batch's places from one that is", async () => {
    const s = await seed();
    const now = Date.now();
    await s.t.run(async (ctx: any) => {
      for (let i = 0; i < 60; i++) {
        await ctx.db.insert("meeting_bots", {
          meet_id: `future-${i}`, user_id: s.ana, team_id: s.team, meeting_url: MEET, platform: "google_meet", bot_id: `bot_f${i}`,
          status: "scheduled", join_at: now + HOUR, attempts: 0, created_at: now - 30 * HOUR, updated_at: now - 30 * HOUR,
        });
      }
    });
    await requestedRow(s.t, s.team, s.ana, { meet_id: "due", bot_id: "bot_due", status: "scheduled", join_at: now - 60_000, updated_at: now - 20 * HOUR });
    const rows = await s.t.query(anyApi.meetingBotsSweep.sweepCandidates, { now });
    expect(rows.map((r: any) => r.bot_id)).toEqual(["bot_due"]);
  });

  test("a bot Recall says is still recording stays, and a bot heard from recently is never read", async () => {
    const f = await frozenBot(30 * 60_000);
    const r = fakeRecall(() => json(changes(["joining_call", f.then], ["in_call_recording", f.then])));
    await withRecall(r.fetchFn, () => f.t.action(anyApi.meetingBotsSweep.sweep, {}));
    expect((await f.read()).bot.status).toBe("recording");
    expect((await f.read()).call.status).toBe("live");

    const quiet = await frozenBot(60_000);
    const none = fakeRecall(() => json({}));
    expect(await withRecall(none.fetchFn, () => quiet.t.action(anyApi.meetingBotsSweep.sweep, {}))).toEqual({ read: 0 });
    expect(none.calls).toHaveLength(0);
  });
});

describe("a status only moves forward", () => {
  test("a repeated or out-of-order status changes nothing", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    // A retried joining and a late waiting room after recording began.
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.joining_call"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_waiting_room"));
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(bot.status).toBe("recording");
    const calls = await t.run(async (ctx: any) => await ctx.db.query("transcripts").collect());
    expect(calls.length).toBe(1);
  });

  test("the first end stays: a later failure neither rewords nor reopens it", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.call_ended", "call_ended_by_host"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.fatal", "bot_errored"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(bot.status).toBe("ended");
    expect(bot.status_words).toBe("The host ended the meeting.");
    const tr = await t.run(async (ctx: any) => await ctx.db.get(bot.transcript_id));
    expect(tr.status).toBe("ended");
  });
});

describe("a late transcript line", () => {
  test("a line after the bot failed before recording opens no call", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.fatal", "meeting_not_found"));
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 1, name: "Ana" }, [["Hello", 1]]));
    await post(t, RECALL_REALTIME_PATH, { event: "participant_events.chat_message", data: { data: { participant: { id: 1, name: "Ana" }, data: { text: "hi", to: "everyone" } }, bot: { id: BOT, metadata: { meet_id: row.meet_id } } } });
    const bot = (await as(String(ana)).query(api.meetingBots.listMine, {}))[0];
    expect(bot.status).toBe("failed");
    expect(bot.transcript_id).toBeNull();
    expect((await t.run(async (ctx: any) => await ctx.db.query("transcripts").collect())).length).toBe(0);
  });

  test("a line after the end writes nothing into the ended call", async () => {
    const { t, as, ana } = await seed();
    const row = await sentBot(t, as, String(ana));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.in_call_recording"));
    await post(t, RECALL_STATUS_PATH, status(row.meet_id, "bot.call_ended"));
    await post(t, RECALL_REALTIME_PATH, line(row.meet_id, { id: 1, name: "Ana" }, [["Late", 1]]));
    const segs = await t.run(async (ctx: any) => await ctx.db.query("transcript_segments").collect());
    expect(segs.length).toBe(0);
    expect((await t.run(async (ctx: any) => await ctx.db.query("transcripts").collect())).length).toBe(1);
  });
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
    const sent = await withChat(200, () => t.action((anyApi as any).meetingBots.announce, { id }));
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
    await withChat(500, () => t.action((anyApi as any).meetingBots.announce, { id }));
    expect((await announces(t)).map((f: any) => f.args[0].attempt)).toEqual([1]);
    await withChat(500, () => t.action((anyApi as any).meetingBots.announce, { id, attempt: 2 }));
    expect((await announces(t)).length).toBe(1);
    const webex = await requestedRow(t, team, ana, { meet_id: "meet-webex", bot_id: "bot_webex", status: "joining", platform: "webex", meeting_url: "https://acme.webex.com/meet/ana" });
    const sent = await withChat(200, () => t.action((anyApi as any).meetingBots.announce, { id: webex }));
    expect(sent).toEqual([]);
  });
});
