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
});
