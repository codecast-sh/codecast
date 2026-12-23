import { mock, setDefaultTimeout, test } from "bun:test";
import { anyApi } from "convex/server";
const old = process.env.OLD === "1";
if (old) { const m = await import("./zzOldScribe"); mock.module("./callScribe", () => m); }
const { setupRecordingTests } = await import("./callRecordings.testkit");
setDefaultTimeout(80_000);
const internal = anyApi as any;
const { seed, world } = setupRecordingTests();
const zz = (ms: number) => new Promise(r => setTimeout(r, ms));
// cl-296, seconds after 16:00:00: when each sync finished on the backend.
const AT = [946.06, 950.12, 953.59, 956.97, 961.79, 966.70, 970.94, 973.98, 976.27];
const UP = [1.6, 1.4, 1.4, 1.5, 1.8, 1.9, 1.9, 1.4, 1.1]; // logged execution + 0.4 uplink
test("replay", async () => {
  const { t, ana, room, as } = await seed();
  world().setParticipants([{ identity: String(ana), name: "Ana", tracks: [] }]);
  process.env.CALL_SCRIBE_SECRET = "test"; process.env.OPENAI_API_KEY = "test";
  await as(String(ana)).mutation((anyApi as any).callRecordings.startRecording, { room_key: room });
  const { scribe } = await import(old ? "/tmp/sc/old/scribe.mjs" : "../../../infra/call-scribe/scribe.mjs");
  class Room { remoteParticipants = new Map(); on() {} async connect() {} async disconnect() {} }
  let i = -2, failedPolls = 0, released = ""; let first = 0; const rem: string[] = [];
  const err = console.error; console.error = (...a: any[]) => { if (String(a[0]).includes("releasing")) released ||= (946.06 + (performance.now() - first) / 1000).toFixed(2); else failedPolls++; };
  const it = scribe({ Room, AudioStream: class {}, RoomEvent: {}, TrackSource: {} }, async (body: string) => {
    i++; const k = i;
    if (k >= 0) await zz(UP[k] * 1000);
    if (k === 0) { first = performance.now(); await t.run(async (ctx: any) => { const j = await ctx.db.query("call_scribes").first(); await ctx.db.patch(j._id, { expires: Date.now() + 3100 }); }); }
    const jobs = await t.mutation(internal.callScribe.sync, { worker: "w", ...JSON.parse(body) });
    if (k >= 0) { rem.push(`${AT[k]}:${jobs[0] ? (jobs[0].remaining / 1000).toFixed(1) : "-"}`); await zz(Math.max(0, k + 1 < AT.length ? AT[k + 1] - AT[k] - 1.5 - UP[k + 1] : 0) * 1000 + (k === 6 ? 1200 : 0)); }
    return jobs.map((j: any) => ({ ...j, url: "", token: j.connected ? undefined : "t" }));
  });
  void it.run();
  while (i < 8) await zz(100);
  console.error = err;
  console.log(old ? "OLD" : "NEW", JSON.stringify({ released, production: "971.87", failedPolls, remaining: rem }));
});
