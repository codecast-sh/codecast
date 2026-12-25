import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { anyApi } from "convex/server";
import { callParticipantKind } from "@codecast/shared/contracts";
import { handleScribe } from "./callScribe";
import { setupRecordingTests, scribeRequest as request, mockScribeAsr } from "./callRecordings.testkit";

setDefaultTimeout(60_000);
const api = anyApi as any;
const internal = anyApi as any;
const { seed, world } = setupRecordingTests();

describe("server transcription", () => {
  test.each([
    ["en", "en"],
    ["zh-CN", "zh"],
    ["yue", null],
  ] as const)("a deliberate join with %s uses a Whisper language hint when available and expires back to clients", async (language, hint) => {
    const { t, ana, ben, room, as } = await seed();
    const original = globalThis.fetch;
    try {
      process.env.CALL_SCRIBE_SECRET = "test";
      process.env.OPENAI_API_KEY = "test";
      await as(String(ben)).mutation(api.calls.joinRoom, { room_key: room, deliberate: true, languages: [language] });
      const ctx = { runQuery: t.query.bind(t), runMutation: t.mutation.bind(t) } as any;
      expect((await handleScribe(ctx, request("wrong"))).status).toBe(401);
      const [job] = await (await handleScribe(ctx, request("test"))).json();
      const claims = JSON.parse(Buffer.from(job.token.split(".")[1], "base64url").toString());
      expect(callParticipantKind(claims.sub)).toBe("agent");
      expect(claims.video)
        .toMatchObject({ hidden: true, room, canPublish: false, canSubscribe: true });
      const turn = { job: job.job, speaker: String(ana), seq: 1, start: 10 };
      const requests = mockScribeAsr(original);
      expect(await (await handleScribe(ctx, request("test", turn))).json()).toBe(true);
      expect(await (await handleScribe(ctx, request("test", turn))).json()).toBe(false);
      expect(requests()).toEqual([hint]);
      const sync = (ms: number) => t.mutation(internal.callScribe.sync, { worker: "worker", connected: [job.job], failed: [], quiet: [{ job: job.job, ms }] });
      await sync(500);
      expect(await t.run(ctx => ctx.db.get(job.job))).not.toHaveProperty("flushed_at");
      await sync(3000);
      expect(await t.run(ctx => ctx.db.get(job.job))).toHaveProperty("flushed_at");
      expect(await t.run(ctx => ctx.db.query("transcript_segments").collect()))
        .toMatchObject([{ speaker_name: "Ana", t0: 110, t1: 910 }]);
      await t.run(ctx => ctx.db.patch(job.job, { expires: Date.now() - 1 }));
      await t.mutation(internal.callScribe.expire, { job: job.job });
      expect(await as(String(ana)).mutation(api.transcripts.start, { room_key: room, auto: true })).toMatchObject({ role: "scribe" });
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a recorded huddle gets words without a client asking to scribe", async () => {
    const { t, ana, ben, room, as } = await seed();
    world().setParticipants([{ identity: String(ana), name: "Ana", tracks: [] }]);
    process.env.CALL_SCRIBE_SECRET = "test";
    process.env.OPENAI_API_KEY = "test";
    const { transcript_id } = await as(String(ana)).mutation(api.callRecordings.startRecording, { room_key: room });
    const poll = { worker: "first", connected: [], failed: [] };
    const [job] = await t.mutation(internal.callScribe.sync, poll);
    expect(job.room).toBe(room);
    expect(await t.mutation(internal.callScribe.sync, { ...poll, worker: "second" })).toEqual([]);
    expect(await as(String(ben)).mutation(api.transcripts.start, { room_key: room, auto: true })).toMatchObject({ role: "observer" });
    const turn = { worker: poll.worker, job: job.job, speaker: String(ben), seq: 1 };
    expect(await t.query(internal.callScribe.checkTurn, turn)).toMatchObject({ id: transcript_id });
    const batch = { ...turn, start: 20, lines: [{ t0: 10, t1: 700, text: "Hello" }] };
    expect(await t.mutation(internal.callScribe.save, batch)).toBe(true);
    expect(await t.mutation(internal.callScribe.save, batch)).toBe(false);
    const lines = await t.run(ctx => ctx.db.query("transcript_segments").collect());
    expect(lines).toMatchObject([{ speaker_name: "Ben", t0: 30, t1: 720, text: "Hello" }]);
    await as(String(ana)).mutation(api.calls.setRoomTranscribeOff, { room_key: room, off: true });
    expect(await t.mutation(internal.callScribe.save, { ...batch, seq: 2 })).toBe(false);
    expect(await t.mutation(internal.callScribe.sync, poll)).toEqual([]);
    await as(String(ana)).mutation(api.calls.setRoomTranscribeOff, { room_key: room, off: false });
    const [next] = await t.mutation(internal.callScribe.sync, poll);
    expect(next.job).not.toBe(job.job);
    await t.mutation(internal.callScribe.sync, { ...poll, failed: [next.job] });
    expect(await as(String(ben)).mutation(api.transcripts.start, { room_key: room, auto: true })).toMatchObject({ transcript_id, role: "scribe" });
  });

  // A call the worker claimed, with both people seated.
  async function claimed() {
    const w = await seed();
    world().setParticipants([{ identity: String(w.ana), name: "Ana", tracks: [] }]);
    process.env.CALL_SCRIBE_SECRET = "test";
    process.env.OPENAI_API_KEY = "test";
    const { t } = w;
    const ana = w.as(String(w.ana)), ben = w.as(String(w.ben));
    const { transcript_id } = await ana.mutation(api.callRecordings.startRecording, { room_key: w.room });
    const poll = { worker: "worker", connected: [] as string[], failed: [] as string[] };
    const [{ job }] = await t.mutation(internal.callScribe.sync, poll);
    const save = (speaker: string, seq: number, text: string, start = 0) => t.mutation(internal.callScribe.save,
      { worker: "worker", job, speaker, seq, start, lines: [{ t0: 0, t1: 5, text }] });
    const said = async () => (await t.run(ctx => ctx.db.query("transcript_segments").collect())).map((l: any) => l.text);
    const take = () => ben.mutation(api.transcripts.start, { room_key: w.room, auto: true });
    const expireNow = async () => {
      await t.run(ctx => ctx.db.patch(job, { expires: Date.now() - 1 }));
      await t.mutation(internal.callScribe.expire, { job });
    };
    return { ...w, ana: String(w.ana), ben: String(w.ben), asAna: ana, asBen: ben, transcript_id, poll, job, save, said, take, expireNow };
  }

  test("every poll renews the lease, so slow polls that all succeed never end a call", async () => {
    const { t, poll, job } = await claimed();
    // cl-296: 7 s left when a poll arrived, and the next answer took 5.
    await t.run(ctx => ctx.db.patch(job, { expires: Date.now() + 7000 }));
    const [renewed] = await t.mutation(internal.callScribe.sync, { ...poll, connected: [job] });
    expect(renewed.remaining).toBe(12_000);
  });

  test("speakers' turns save in any order, each speaker's once", async () => {
    const { ana, ben, save, said } = await claimed();
    expect(await save(ben, 2, "ben first")).toBe(true);
    expect(await save(ana, 1, "ana slower")).toBe(true);
    expect(await save(ben, 2, "ben first")).toBe(false);
    expect(await save(ana, 1, "ana slower")).toBe(false);
    expect(await save(ana, 3, "ana next")).toBe(true);
    expect(await said()).toEqual(["ben first", "ana slower", "ana next"]);
  });

  test.each(["failed", "expired"])("a job that %s hands over at once and still takes the words captured before, once", async (how) => {
    const { t, ana, ben, asBen, poll, job, transcript_id, save, said, take, expireNow } = await claimed();
    await save(ana, 1, "before");
    if (how === "failed") expect(await t.mutation(internal.callScribe.sync, { ...poll, failed: [job] })).toEqual([]);
    else await expireNow();
    expect(await take()).toMatchObject({ transcript_id, role: "scribe" });
    expect(await save(ana, 1, "before")).toBe(false);
    expect(await save(ana, 2, "waiting")).toBe(true);
    expect(await save(ben, 3, "mid sentence")).toBe(true);
    // Words from after the release belong to the window that took over.
    await save(ben, 4, "overlap", 60_000);
    await asBen.mutation(api.transcripts.appendSegments, { transcript_id,
      segments: [{ speaker_id: ben, speaker_name: "Ben", text: "window", t0: 60_000, t1: 60_100 }] });
    expect(await said()).toEqual(["before", "waiting", "mid sentence", "window"]);
    expect(await t.mutation(internal.callScribe.sync, { ...poll, connected: [job] })).toEqual([]);
    await expireNow();
    expect(await t.run(ctx => ctx.db.get(job))).toBeNull();
    expect(await save(ana, 5, "too late")).toBe(false);
    expect((await t.run(ctx => ctx.db.get(transcript_id)) as any).scribe_open).toBeUndefined();
  });

  test("switching transcription off refuses a released job's captured words, even once it is back on", async () => {
    const { t, ana, asAna, room, poll, job, save, said } = await claimed();
    await t.mutation(internal.callScribe.sync, { ...poll, failed: [job] });
    await asAna.mutation(api.calls.setRoomTranscribeOff, { room_key: room, off: true });
    expect(await save(ana, 1, "private")).toBe(false);
    await asAna.mutation(api.calls.setRoomTranscribeOff, { room_key: room, off: false });
    expect(await save(ana, 1, "private")).toBe(false);
    expect(await said()).toEqual([]);
  });

  test("a released job does not stop the server from taking the call again", async () => {
    const { t, room, ana, asBen, poll, job, save, take } = await claimed();
    await t.mutation(internal.callScribe.sync, { ...poll, failed: [job] });
    await asBen.mutation(api.calls.joinRoom, { room_key: room, deliberate: true });
    const jobs = await t.mutation(internal.callScribe.sync, poll);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].job).not.toBe(job);
    expect(await take()).toMatchObject({ role: "observer" });
    expect(await save(ana, 1, "from the first job")).toBe(true);
  });
});
