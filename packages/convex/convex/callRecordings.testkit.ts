import { afterEach, beforeEach } from "bun:test";
import { convexTest } from "convex-test";
import { dmRoomKey } from "@codecast/shared/contracts";
import schema from "./schema";
import { hashToken } from "./apiTokens";

// The recording tests' world (callRecordings.test.ts): the env a configured
// server holds, a fake LiveKit (Twirp over fetch) and a fake R2 (presigned
// DELETE, HEAD and list), installed on globalThis.fetch until restore().

export const ENV: Record<string, string> = {
  LIVEKIT_URL: "wss://lk.test",
  LIVEKIT_API_KEY: "APIk",
  LIVEKIT_API_SECRET: "secret",
  R2_ENDPOINT: "https://acct.r2.test",
  CALL_REC_R2_BUCKET: "codecast-call-recordings",
  CALL_REC_R2_ACCESS_KEY_ID: "rec-key",
  CALL_REC_R2_SECRET_ACCESS_KEY: "rec-secret",
  CONVEX_SITE_URL: "https://site.test",
};

// ── A fake LiveKit and a fake bucket ──────────────────────────────────────

type FakeEgress = { egress_id: string; room_name: string; status: string; kind: "room" | "track"; request: any; file_results: any[]; error?: string };
export const NS = (ms: number) => String(ms * 1e6);
const RUNNING = ["EGRESS_STARTING", "EGRESS_ACTIVE", "EGRESS_ENDING"];

export function fakeWorld() {
  const egresses = new Map<string, FakeEgress>();
  const calls: Array<{ method: string; body: any }> = [];
  const deletes: string[] = [];
  // What is in the bucket: key to size, and when each was written (a key
  // with no time reads as written long ago).
  const objects = new Map<string, number>();
  const modified = new Map<string, number>();
  let participants: any[] = [];
  let n = 0;
  // The start request reaches LiveKit, which starts the egress, but its
  // answer never comes back (a timeout, a dropped connection).
  let loseStartAnswers = false;
  // Refusals LiveKit gives the next starts of each kind, in order: the
  // resource_exhausted text for each (a busy minute, or spent minutes).
  const refusals: Record<"room" | "track", string[]> = { room: [], track: [] };
  const realFetch = globalThis.fetch;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const info = (e: FakeEgress) => ({
    egress_id: e.egress_id,
    room_name: e.room_name,
    status: e.status,
    [e.kind === "room" ? "room_composite" : "track_composite"]: e.request,
    file_results: e.file_results,
    ...(e.error ? { error: e.error } : {}),
  });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (url.startsWith(ENV.R2_ENDPOINT)) {
      const u = new URL(url);
      const key = decodeURIComponent(u.pathname.replace(/^\/codecast-call-recordings\/?/, ""));
      if (init?.method === "DELETE") {
        deletes.push(key);
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (init?.method === "HEAD") {
        const size = objects.get(key);
        return size === undefined ? new Response(null, { status: 404 }) : new Response(null, { status: 200, headers: { "content-length": String(size), "last-modified": new Date(1_790_000_000_000).toUTCString() } });
      }
      if (u.searchParams.get("list-type") === "2") {
        const prefix = u.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
        const at = (k: string) => new Date(modified.get(k) ?? 1_700_000_000_000).toISOString();
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${at(k)}</LastModified></Contents>`).join("")}</ListBucketResult>`, { status: 200 });
      }
      throw new Error(`unexpected R2 request ${init?.method ?? "GET"} ${url}`);
    }
    const m = url.match(/\/twirp\/livekit\.(\w+\/\w+)$/);
    if (!m) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(init?.body ?? "{}");
    calls.push({ method: m[1], body });
    switch (m[1]) {
      case "Egress/StartRoomCompositeEgress":
      case "Egress/StartTrackCompositeEgress": {
        const kind = m[1] === "Egress/StartRoomCompositeEgress" ? "room" : "track";
        const refusal = refusals[kind].shift();
        if (refusal !== undefined) return json(429, { code: "resource_exhausted", msg: refusal });
        const e: FakeEgress = { egress_id: `EG_${++n}`, room_name: body.room_name, status: "EGRESS_STARTING", kind, request: body, file_results: [] };
        egresses.set(e.egress_id, e);
        if (loseStartAnswers) throw new TypeError("fetch failed");
        return json(200, info(e));
      }
      case "Egress/StopEgress": {
        const e = egresses.get(body.egress_id);
        if (!e) return json(404, { code: "not_found", msg: "egress not found" });
        if (!["EGRESS_STARTING", "EGRESS_ACTIVE"].includes(e.status)) return json(412, { code: "failed_precondition", msg: "egress not active" });
        e.status = "EGRESS_ENDING";
        return json(200, info(e));
      }
      case "Egress/ListEgress": {
        if (body.egress_id) {
          const e = egresses.get(body.egress_id);
          return e ? json(200, { items: [info(e)] }) : json(404, { code: "not_found", msg: "egress not found" });
        }
        const items = [...egresses.values()].filter((e) => (!body.room_name || e.room_name === body.room_name) && (!body.active || RUNNING.includes(e.status)));
        return json(200, { items: items.map(info) });
      }
      case "RoomService/ListParticipants":
        return json(200, { participants });
      default:
        throw new Error(`unexpected LiveKit method ${m[1]}`);
    }
  }) as any;
  return {
    egresses,
    calls,
    deletes,
    objects,
    modified,
    stops: () => calls.filter((c) => c.method === "Egress/StopEgress").map((c) => c.body.egress_id),
    setParticipants: (p: any[]) => (participants = p),
    loseStartAnswers: (on: boolean) => (loseStartAnswers = on),
    refuse: (kind: "room" | "track", ...msgs: string[]) => refusals[kind].push(...msgs),
    starts: (kind: "room" | "track") =>
      calls.filter((c) => c.method === (kind === "room" ? "Egress/StartRoomCompositeEgress" : "Egress/StartTrackCompositeEgress")).length,
    fail(id: string, error: string) {
      const e = egresses.get(id)!;
      e.status = "EGRESS_FAILED";
      e.error = error;
    },
    activate(id: string, filename: string, startedAt: number) {
      const e = egresses.get(id)!;
      e.status = "EGRESS_ACTIVE";
      e.file_results = [{ filename, started_at: NS(startedAt) }];
    },
    complete(id: string, filename: string, startedAt: number, durationMs: number) {
      const e = egresses.get(id)!;
      e.status = "EGRESS_COMPLETE";
      e.file_results = [{ filename, started_at: NS(startedAt), ended_at: NS(startedAt + durationMs), duration: NS(durationMs), size: "123456" }];
      objects.set(filename, 123456);
    },
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

export const scribeRequest = (token: string, turn?: object) => new Request("https://site.test/calls/scribe", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "x-worker": "worker",
    ...(turn ? { "x-turn": JSON.stringify(turn) } : {}) },
  body: turn ? new Blob([new Uint8Array(48044)], { type: "audio/wav" }) : JSON.stringify({ connected: [], failed: [] }),
});

export function mockScribeAsr(original: typeof fetch) {
  const requests: string[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    if (!String(input).endsWith("/v1/audio/transcriptions")) return original(input, init);
    requests.push(init.body.get("language"));
    return Response.json({ segments: [{ start: 0.1, end: 0.9, text: "A turn" }, { start: 0.91, end: 1, text: "안녕하세요 감사합니다" }] });
  }) as typeof fetch;
  return () => requests;
}

export const TOKEN = "r".repeat(64);
const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./closedPictures.ts": () => import("./closedPictures"),
  "./callRecordings.ts": () => import("./callRecordings"),
  "./callRecordingStart.ts": () => import("./callRecordingStart"),
  "./vendorCoverage.ts": () => import("./vendorCoverage"),
  "./callStage.ts": () => import("./callStage"),
  "./liveSearch.ts": () => import("./liveSearch"),
  "./callScribe.ts": () => import("./callScribe"),
  "./recordedWords.ts": () => import("./recordedWords"),
  "./calls.ts": () => import("./calls"),
  "./callGuests.ts": () => import("./callGuests"),
  "./transcripts.ts": () => import("./transcripts"),
  "./callChat.ts": () => import("./callChat"),
  "./publicShare.ts": () => import("./publicShare"),
  "./dispatch.ts": () => import("./dispatch"),
  "./teamFeatures.ts": () => import("./teamFeatures"),
  "./orgRoles.ts": () => import("./orgRoles"),
};

/** Let what was just scheduled at 0 run (startRun, stopEgresses, deletes). */
export async function settle(t: any) {
  await new Promise((r) => setTimeout(r, 30));
  await t.finishInProgressScheduledFunctions();
}

/** Retire every run's own loop, so a test drives each look by hand and a
 *  loop firing on its own clock mid-test cannot race it. */
export const quietLoops = (t: any) =>
  t.run(async (ctx: any) => {
    for (const l of await ctx.db.query("call_recording_loops").collect()) await ctx.db.patch(l._id, { gen: -1 });
  });

export function setupRecordingTests(mods: Record<string, () => Promise<unknown>> = modules) {
  const saved: Record<string, string | undefined> = {};
  const recordingEnv = { ...ENV, CALL_SCRIBE_SECRET: "", OPENAI_API_KEY: "" };
  let world: ReturnType<typeof fakeWorld>;
  // Every backend a test made. A run's loop keeps its own clock, and fetch is
  // global: a loop left alive would look at the NEXT test's fake LiveKit (the
  // room keys repeat, since convex-test ids do). So each test's loops retire
  // when it ends.
  const backends: any[] = [];
  beforeEach(() => {
    for (const [k, v] of Object.entries(recordingEnv)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    world = fakeWorld();
  });
  afterEach(async () => {
    for (const t of backends.splice(0)) {
      // Whatever the test left in flight (a start a last press scheduled)
      // finishes against this test's world, then its loops retire.
      await settle(t);
      await quietLoops(t);
    }
    world.restore();
    for (const k of Object.keys(recordingEnv)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // ── A team, a room, two people in it, one outsider ────────────────────────

  async function seed() {
    const t = convexTest(schema, mods);
    backends.push(t);
    const now = Date.now();
    const ids = await t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x", features: { calls: true } } as any);
      const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "y", features: { calls: true } } as any);
      const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" } as any);
      const ben = await ctx.db.insert("users", { name: "Ben" } as any);
      const cat = await ctx.db.insert("users", { name: "Cat" } as any);
      for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
      await ctx.db.insert("team_memberships", { user_id: cat, team_id: other, role: "member", joined_at: now } as any);
      await ctx.db.insert("api_tokens", { user_id: ben, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
      const room = dmRoomKey(String(ana), String(ben));
      for (const [u, name] of [[ana, "Ana"], [ben, "Ben"]] as const) {
        await ctx.db.insert("call_members", { room_key: room, team_id: team, user_id: u, user_name: name, joined_at: now, last_seen: now, muted: false, camera: false, sharing: false } as any);
      }
      return { team, ana, ben, cat, room };
    });
    const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
    return { t, ...ids, as };
  }

  return { seed, world: () => world };
}
