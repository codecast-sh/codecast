import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { encode as encodeJpeg } from "jpeg-js";
import { dmRoomKey } from "@codecast/shared/contracts";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { kickShareFeed } from "./callShareFeed";
import { deleteShareFrames } from "./lib/shareFrameRows";

const internal = anyApi as any;

const ENV: Record<string, string> = {
  R2_ENDPOINT: "https://acct.r2.test",
  CALL_REC_R2_BUCKET: "codecast-call-recordings",
  CALL_REC_R2_ACCESS_KEY_ID: "rec-key",
  CALL_REC_R2_SECRET_ACCESS_KEY: "rec-secret",
};
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
/** What the bucket answers for the live picture, and what was asked. */
let picture: Uint8Array | null = null;
const gets: string[] = [];

/** A JPEG of a gray screen at `level`, the way LiveKit writes the live frame. */
function jpeg(level: number, w = 320, h = 180): Uint8Array {
  const data = Buffer.alloc(w * h * 4, level);
  return new Uint8Array(encodeJpeg({ data, width: w, height: h }, 80).data);
}

beforeEach(() => {
  for (const [k, val] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = val;
  }
  picture = null;
  gets.length = 0;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.startsWith(ENV.R2_ENDPOINT) && (init?.method ?? "GET") === "GET") {
      gets.push(decodeURIComponent(new URL(url).pathname));
      return picture ? new Response(picture, { status: 200 }) : new Response(null, { status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as any;
});
afterEach(() => {
  for (const [k, val] of Object.entries(saved)) {
    if (val === undefined) delete process.env[k];
    else process.env[k] = val;
  }
  globalThis.fetch = realFetch;
});

const LIVE_KEY = "calls/t/1-composite-live.jpeg";

/** A room where Cam shares, Ben fed an agent session into the live call, and
 *  (unless told otherwise) Record is on. */
async function seed(opts: { filmed?: boolean; routes?: "agent" | "scribe" | "after" | "none"; sharing?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x", features: { calls: true } });
    const cam = await ctx.db.insert("users", { name: "Cam" });
    const ben = await ctx.db.insert("users", { name: "Ben" });
    for (const u of [cam, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now });
    const room = dmRoomKey(String(cam), String(ben));
    for (const [u, name] of [[cam, "Cam"], [ben, "Ben"]] as const) {
      await ctx.db.insert("call_members", { room_key: room, team_id: team, user_id: u, user_name: name, joined_at: now, last_seen: now, muted: false, camera: false, sharing: u === cam && opts.sharing !== false });
    }
    const conv = await ctx.db.insert("conversations", { user_id: ben, team_id: team, agent_type: "claude_code", status: "active", title: "Agent", started_at: now, updated_at: now } as any);
    const kind = opts.routes ?? "agent";
    const routes =
      kind === "none"
        ? []
        : [{ kind: "session", target: String(conv), mode: kind === "after" ? "after" : "live", sent_seq: 0, added_by: ben, ...(kind === "scribe" ? { role: "scribe" } : {}) }];
    const call = await ctx.db.insert("transcripts", { room_key: room, team_id: team, started_by: ben, status: "live", started_at: now - 60_000, routes, last_seq: 0, short_id: "cl-7" } as any);
    const run = await ctx.db.insert("call_recordings", {
      transcript_id: call,
      room_key: room,
      team_id: team,
      kind: "composite",
      status: opts.filmed === false ? "ready" : "recording",
      r2_key: "calls/t/1-composite.mp4",
      live_frame_key: opts.filmed === false ? undefined : LIVE_KEY,
      started_by: cam,
      requested_at: now - 30_000,
      updated_at: now,
    } as any);
    return { team, cam, ben, room, conv, call, run };
  });
  return { t, ...ids };
}

const kick = (t: any, room: string) => t.run((ctx: any) => kickShareFeed(ctx, room));
const feed = (t: any) => t.run(async (ctx: any) => (await ctx.db.query("call_share_feeds").collect())[0] ?? null);
const shareEvents = (t: any) =>
  t.run(async (ctx: any) => (await ctx.db.query("call_share_frames").collect()).map((e: any) => `${e.kind}:${e.names}${e.reason ? `:${e.reason}` : ""}`));
const routeOf = (t: any, call: string) => t.run(async (ctx: any) => (await ctx.db.get(call)).routes[0]);
/** Retire the loop so nothing fires on its own clock after the test. */
const retire = (t: any) => t.run(async (ctx: any) => { for (const f of await ctx.db.query("call_share_feeds").collect()) await ctx.db.patch(f._id, { gen: -1 }); });

describe("the privacy gate", () => {
  test("a filmed room that feeds an agent starts the loop on a sharer's beat", async () => {
    const { t, room } = await seed();
    await kick(t, room);
    expect(await feed(t)).toMatchObject({ looping: true, gen: 1, sharing: [] });
    // A second beat while the loop runs starts nothing new.
    await kick(t, room);
    expect((await feed(t)).gen).toBe(1);
    await retire(t);
  });

  for (const [what, opts] of [
    ["a room nobody records", { filmed: false }],
    ["a call that feeds no agent", { routes: "none" }],
    ["a call whose only agent is its Scribe", { routes: "scribe" }],
    ["a call whose agent gets the record after", { routes: "after" }],
  ] as const) {
    test(`${what} gets no loop and no pictures`, async () => {
      const { t, room } = await seed(opts as any);
      await kick(t, room);
      expect(await feed(t)).toBeNull();
    });
  }

  test("a look that finds the recording gone ends the loop and says the pictures stop", async () => {
    const { t, room, call, run } = await seed();
    await kick(t, room);
    const plan = await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 });
    expect(plan).toMatchObject({ names: "Cam", start_pending: true, live_frame_key: LIVE_KEY });
    await t.run((ctx: any) => ctx.db.patch(run, { status: "stopping" }));
    expect(await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 })).toBeNull();
    expect(await shareEvents(t)).toEqual(["start:Cam", "stop:Cam:unfilmed"]);
    expect((await feed(t)).looping).toBe(false);
    expect((await routeOf(t, call)).frames_at).toBeDefined();
  });
});

describe("a share starting and stopping", () => {
  test("the fed agent is owed the screen from the start, and told when it stops", async () => {
    const { t, room, call, cam } = await seed();
    await kick(t, room);
    expect((await routeOf(t, call)).frames_at).toBeUndefined();
    await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 });
    const mark = (await routeOf(t, call)).frames_at;
    const [start] = await t.run(async (ctx: any) => await ctx.db.query("call_share_frames").collect());
    // The watermark sits just before the start, so the start is delivered.
    expect(start.at).toBeGreaterThan(mark);
    // A second look while Cam still shares says nothing new.
    await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 });
    expect(await shareEvents(t)).toEqual(["start:Cam"]);
    await t.run(async (ctx: any) => {
      const m = (await ctx.db.query("call_members").collect()).find((r: any) => String(r.user_id) === String(cam));
      await ctx.db.patch(m._id, { sharing: false });
    });
    expect(await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 })).toBeNull();
    expect(await shareEvents(t)).toEqual(["start:Cam", "stop:Cam:ended"]);
  });

  test("a replaced loop's look does nothing", async () => {
    const { t, room } = await seed();
    await kick(t, room);
    expect(await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 99 })).toBeNull();
    expect(await shareEvents(t)).toEqual([]);
    await retire(t);
  });
});

describe("keeping frames", () => {
  test("the loop keeps the first picture, skips a same one, keeps a changed one once it settles", async () => {
    const { t, room } = await seed();
    await kick(t, room);
    picture = jpeg(40);
    await t.action(internal.callShareFeed.look, { room_key: room, gen: 1 });
    expect(gets).toEqual([`/codecast-call-recordings/${LIVE_KEY}`]);
    let frames = await t.run(async (ctx: any) => (await ctx.db.query("call_share_frames").collect()).filter((e: any) => e.kind === "frame"));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ names: "Cam", width: 320, height: 180 });
    const stored = await t.run(async (ctx: any) => (await ctx.storage.get(frames[0].storage_id))?.type ?? null);
    expect(stored).toBe("image/jpeg");
    expect((await feed(t)).start_pending).toBeUndefined();

    // The same screen: nothing kept.
    await t.action(internal.callShareFeed.look, { room_key: room, gen: 1 });
    // A new screen, past the gap, that looks the same as the look before.
    await t.run(async (ctx: any) => {
      const f = (await ctx.db.query("call_share_feeds").collect())[0];
      await ctx.db.patch(f._id, { kept_at: [Date.now() - 20_000] });
    });
    picture = jpeg(220);
    const settled = new Uint8Array(64 * 36).fill(220).buffer;
    await t.action(internal.callShareFeed.look, { room_key: room, gen: 1, prev: settled });
    frames = await t.run(async (ctx: any) => (await ctx.db.query("call_share_frames").collect()).filter((e: any) => e.kind === "frame"));
    expect(frames).toHaveLength(2);
    await retire(t);
  });

  test("a live picture that is not there yet keeps nothing", async () => {
    const { t, room } = await seed();
    await kick(t, room);
    await t.action(internal.callShareFeed.look, { room_key: room, gen: 1 });
    expect(await shareEvents(t)).toEqual(["start:Cam"]);
    await retire(t);
  });

  test("deleting the recording run deletes its frames and their pictures", async () => {
    const { t, room, run, call } = await seed();
    await kick(t, room);
    picture = jpeg(40);
    await t.action(internal.callShareFeed.look, { room_key: room, gen: 1 });
    await retire(t);
    const [frame] = await t.run(async (ctx: any) => (await ctx.db.query("call_share_frames").collect()).filter((e: any) => e.kind === "frame"));
    expect(await t.run((ctx: any) => deleteShareFrames(ctx, { runId: run }))).toBe(2);
    expect(await t.run(async (ctx: any) => (await ctx.storage.get(frame.storage_id)) === null)).toBe(true);
    // The call's own delete takes the loop's row too.
    await t.run((ctx: any) => deleteShareFrames(ctx, { transcriptId: call }));
    expect(await feed(t)).toBeNull();
  });
});

describe("a hosted assistant", () => {
  test("keeps hearing the words and is never owed a picture", async () => {
    const { t, room, call, conv } = await seed();
    await t.run((ctx: any) => ctx.db.patch(conv, { agent_type: "codecast" }));
    await kick(t, room);
    await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 });
    expect((await routeOf(t, call)).frames_at).toBeUndefined();
    // Found once: the share's next looks read the answer off the loop's row.
    expect((await feed(t)).no_frames).toEqual([String(conv)]);
    await t.mutation(internal.callShareFeed.beginShareLook, { room_key: room, gen: 1 });
    expect((await routeOf(t, call)).frames_at).toBeUndefined();
    await retire(t);
  });
});
