// A huddle nobody transcribed, read from its video after it ends: the real
// handlers from the press of Record to the digest, against a fake LiveKit, a
// fake bucket that serves a file made here, and a fake transcriber that is
// handed real audio. Sound is synthetic: a tone where somebody speaks.
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { anyApi } from "convex/server";
import { TRANSCRIBE_MAX_BYTES } from "@codecast/shared/contracts";
import { ENV, quietLoops, settle, setupRecordingTests } from "./callRecordings.testkit";
import { allModules } from "./testModules.testkit";
import { READ_TRIES } from "./recordedWords";

setDefaultTimeout(60_000);
const api = anyApi as any;
const internal = anyApi as any;
const { seed, world } = setupRecordingTests(allModules);
const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recorded-words-"));

function make(name: string, args: string[]): string {
  const file = path.join(dir, name);
  const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", ...args, file]);
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
  return file;
}

/** An MP4 like the recorder's: a picture, and noise at a speaking level heard
 *  only in `spans` (seconds). */
function video(name: string, seconds: number, spans: Array<[number, number]>, bitrate = "128k"): Uint8Array {
  const on = spans.map(([a, b]) => `between(t,${a},${b})`).join("+") || "0";
  const file = make(`${name}.mp4`, [
    "-f", "lavfi", "-i", `color=size=64x64:rate=1:duration=${seconds}`,
    "-f", "lavfi", "-i", `anoisesrc=r=48000:d=${seconds}:a=0.2:c=pink:seed=1`,
    "-af", `volume='${on}':eval=frame`, "-ac", "2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-aac_coder", "fast", "-b:a", bitrate,
  ]);
  return new Uint8Array(fs.readFileSync(file));
}

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

type Heard = { start: number; end: number; text: string; no_speech_prob?: number; avg_logprob?: number };
const long = "we agreed to ship the new version on Friday and tell the team ".repeat(5).trim();
let files: Map<string, Uint8Array>;
let asr: Array<{ bytes: number; seconds: number }>;
let answer: (n: number, seconds: number) => Heard[] | number;
let summaries: string[];
let anthropicKey: string | undefined;

beforeEach(() => {
  files = new Map();
  asr = [];
  summaries = [];
  answer = () => [];
  process.env.OPENAI_API_KEY = "test";
  anthropicKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  const base = globalThis.fetch;
  // world.restore() puts the real fetch back after each test.
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.endsWith("/v1/audio/transcriptions")) {
      const audio = new Uint8Array(await (init.body.get("file") as Blob).arrayBuffer());
      const file = path.join(dir, `asr-${asr.length}.m4a`);
      fs.writeFileSync(file, audio);
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=duration", "-of", "csv=p=0", file]);
      const seconds = Number(String(probe.stdout));
      if (!(seconds > 0)) throw new Error(`not audio: ${probe.stderr}`);
      asr.push({ bytes: audio.length, seconds });
      const said = answer(asr.length - 1, seconds);
      return typeof said === "number" ? new Response("overloaded", { status: said }) : Response.json({ segments: said });
    }
    if (url.includes("/v1/messages")) {
      const prompt = JSON.stringify(JSON.parse(init.body).messages);
      if (prompt.includes("3-7 word title")) summaries.push(prompt);
      return Response.json({ content: [{ type: "text", text: '{"title":"Friday ship","summary":"The new version ships on Friday.","action_items":["Tell the team"]}' }], stop_reason: "end_turn", usage: {} });
    }
    if (url.startsWith(ENV.R2_ENDPOINT) && !init?.method && init?.headers?.Range) {
      const key = decodeURIComponent(new URL(url).pathname.replace(/^\/codecast-call-recordings\/?/, ""));
      const bytes = files.get(key);
      if (!bytes) return new Response(null, { status: 404 });
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)!;
      return new Response(bytes.slice(Number(from), Number(to) + 1), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${bytes.length}` } });
    }
    return base(input, init);
  }) as any;
});
afterEach(() => {
  if (anthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = anthropicKey;
});

const callOf = (t: any, id: string) => t.run((ctx: any) => ctx.db.get(id));
const linesOf = (t: any) => t.run((ctx: any) => ctx.db.query("transcript_segments").collect());
const scheduled = async (t: any, name: string) =>
  (await t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.replace(".js", "").endsWith(name));

type Seeded = Awaited<ReturnType<typeof seed>>;

/** The ways a huddle ends: its grace runs out, the sweep finds it left
 *  behind, or somebody starts the next one in its room. */
const ENDINGS: Record<string, (s: Seeded) => (id: string) => Promise<unknown>> = {
  grace: (s) => (id) => s.t.mutation(internal.transcripts.endIdleTranscript, { transcript_id: id }),
  sweep: (s) => () => s.t.mutation(internal.transcripts.sweepOrphanedLive, {}),
  "next huddle": (s) => async () => {
    await s.t.run(async (ctx: any) => { for (const r of await ctx.db.query("call_room_state").collect()) await ctx.db.patch(r._id, { emptied_at: Date.now() - 10 * 60_000 }); });
    await s.as(String(s.ana)).mutation(api.calls.joinRoom, { room_key: s.room });
  },
};

async function leftAlone(s: Seeded, id: string) {
  expect(await callOf(s.t, id)).toMatchObject({ status: "ended", last_seq: 0 });
  expect((await callOf(s.t, id)).transcribe_status).toBeUndefined();
  expect(await scheduled(s.t, "recordedWords:next")).toHaveLength(0);
  expect(await linesOf(s.t)).toEqual([]);
  expect(asr).toHaveLength(0);
}

/** Record is pressed, the call runs, everybody leaves and the grace passes.
 *  The video began `lateMs` into the call. */
async function recorded(s: Seeded, opts: { lateMs?: number; during?: (id: string) => Promise<unknown>; press?: string; end?: (id: string) => Promise<unknown> } = {}) {
  const { t, ana, ben, room, as } = s;
  const lk = world();
  lk.setParticipants([{ identity: String(ana), name: "Ana", tracks: [] }]);
  const { transcript_id, recording_id } = await as(opts.press ?? String(ana)).mutation(api.callRecordings.startRecording, { room_key: room });
  await settle(t);
  await quietLoops(t);
  const call = await callOf(t, transcript_id);
  const row = await callOf(t, recording_id);
  const began = call.started_at + (opts.lateMs ?? 0);
  lk.activate(row.egress_id, row.r2_key, began);
  await t.action(internal.callRecordings.reconcileRun, { run_id: recording_id, once: true });
  await opts.during?.(transcript_id);
  for (const who of [ana, ben]) await as(String(who)).mutation(api.calls.leaveRoom, { room_key: room, hangup: true });
  await t.run((ctx: any) => ctx.db.patch(transcript_id, { idle_since: Date.now() - 10 * 60_000 }));
  const end = opts.end ?? ((id: string) => t.mutation(internal.transcripts.endIdleTranscript, { transcript_id: id }));
  await end(transcript_id);
  await settle(t);
  return {
    id: transcript_id as string,
    /** LiveKit finishes the file and the pass runs to its end. */
    async saved(bytes: Uint8Array) {
      files.set(row.r2_key, bytes);
      lk.complete(row.egress_id, row.r2_key, began, 60_000);
      await t.action(internal.callRecordings.reconcileRun, { run_id: recording_id, once: true });
      await pass(t, transcript_id);
    },
  };
}

/** Run the pass to its end, taking each of its waits (a file still saving, a
 *  try again in a minute) as passed. */
async function pass(t: any, id: string) {
  for (let i = 0; i < 4_000; i++) {
    const p = (await callOf(t, id)).recorded_words;
    if (!p) break;
    const waiting = (await scheduled(t, "recordedWords:next")).find((f: any) => f.state.kind === "pending" && f.args[0].turn === p.turn && f.scheduledTime > Date.now() + 1_000);
    if (waiting) {
      await t.run((ctx: any) => ctx.scheduler.cancel(waiting._id));
      await t.mutation(internal.recordedWords.next, waiting.args[0]);
    } else await new Promise((r) => setTimeout(r, 10));
  }
  for (let i = 0; i < 4; i++) await settle(t);
}

describe("a huddle nobody transcribed", () => {
  test.skipIf(!ffmpeg)("gets its words, then ends once: one summary, one digest, one call_ended", async () => {
    const s = await seed();
    const { t, ana, room } = s;
    await t.run(async (ctx: any) => ctx.db.insert("call_room_state", { room_key: room, team_id: s.team, locked: true, locked_by: ana, private: true, updated_at: 1 }));
    await t.run(async (ctx: any) => ctx.db.insert("agent_tasks", {
      user_id: ana, title: "After a call", prompt: "read it", status: "scheduled", schedule_type: "event", event_filter: { event_type: "call_ended" },
      mode: "propose", run_at: Date.now(), run_count: 0, retry_count: 0, created_at: 1, updated_at: 1,
    }));
    // Speech at 2 to 6 s and 20 to 30 s of the film. The transcriber is sent
    // that and a second of quiet around each, 18 s in all.
    answer = () => [
      { start: 1, end: 5, text: "Hello there." },
      { start: 5.2, end: 6.8, text: "Thanks for watching!" },
      { start: 7, end: 17, text: long },
      { start: 17.2, end: 18, text: "you", no_speech_prob: 0.9, avg_logprob: -1.4 },
    ];
    const call = await recorded(s, { lateMs: 5_000 });
    // The file is still saving: nothing has ended, and nothing is read yet.
    expect(await callOf(t, call.id)).toMatchObject({ status: "ended", transcribe_status: "pending", summary_status: "pending", last_seq: 0 });
    expect(await scheduled(t, "transcripts:generateSummary")).toHaveLength(0);
    expect(asr).toHaveLength(0);

    await call.saved(video("talk", 40, [[2, 6], [20, 30]]));
    expect((await linesOf(t)).map(({ seq, speaker_id, speaker_name, text, t0, t1 }: any) => ({ seq, speaker_id, speaker_name, text, t0, t1 }))).toEqual([
      { seq: 1, speaker_id: "mic", speaker_name: "Unidentified speaker", text: "Hello there.", t0: 7_000, t1: 11_000 },
      { seq: 2, speaker_id: "mic", speaker_name: "Unidentified speaker", text: long, t0: 25_000, t1: 35_000 },
    ].map((l) => ({ ...l, t0: expect.closeTo(l.t0, -2), t1: expect.closeTo(l.t1, -2) })));
    const row = await callOf(t, call.id);
    expect(row).toMatchObject({ transcribe_status: "done", summary_status: "done", title: "Friday ship", private: true });
    expect(row.participants).toBeUndefined();
    expect(row.recorded_words).toBeUndefined();
    expect(asr.map((a) => Math.round(a.seconds))).toEqual([18]);
    expect(await scheduled(t, "transcripts:generateSummary")).toHaveLength(1);
    expect(await scheduled(t, "transcripts:deliverRoutes")).toHaveLength(1);
    expect(await scheduled(t, "chat:postCallDigest")).toHaveLength(1);
    expect(await scheduled(t, "agentTasks:matchTaskTriggers")).toHaveLength(1);
    // The model is told nobody is identified, never that names are exact.
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("nobody is identified");
    expect(summaries[0]).not.toContain("exactly attributed");
  });

  test.skipIf(!ffmpeg)("a call too long for one request is read in pieces under the limit, each line once and in order", async () => {
    const s = await seed();
    // Ten seconds, nine of them speech, over and over for 27 minutes.
    video("ten", 10, [[0, 9]], "320k");
    const times = 162;
    const file = make("long.mp4", ["-stream_loop", String(times - 1), "-i", path.join(dir, "ten.mp4"), "-c", "copy"]);
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=bit_rate,nb_frames,duration", "-of", "json", file]);
    const { bit_rate, nb_frames, duration } = JSON.parse(String(probe.stdout)).streams[0];
    const total = (Number(nb_frames) * 1024) / 48_000;
    expect((Number(bit_rate) * total) / 8).toBeGreaterThan(TRANSCRIBE_MAX_BYTES);
    answer = (n, seconds) => [{ start: 0.5, end: 8, text: `piece ${n} opens` }, { start: seconds - 8, end: seconds - 1, text: `piece ${n} closes` }];
    const call = await recorded(s);
    await call.saved(new Uint8Array(fs.readFileSync(file)));
    expect(asr.length).toBeGreaterThan(2);
    for (const piece of asr) expect(piece.bytes).toBeLessThan(TRANSCRIBE_MAX_BYTES);
    // Every second of the call was read, once.
    expect(asr.reduce((n, p) => n + p.seconds, 0)).toBeCloseTo(total, 1);
    const lines = await linesOf(s.t);
    expect(lines.map((l: any) => l.text)).toEqual(asr.flatMap((_, n) => [`piece ${n} opens`, `piece ${n} closes`]));
    expect(lines.map((l: any) => l.t0)).toEqual(lines.map((l: any) => l.t0).sort((a: number, b: number) => a - b));
    // Where it falls in the film: ffmpeg 8 and later leave a gap at each join of the loop, 2.5 s in all.
    expect(Math.abs(lines.at(-1).t1 - (Number(duration) * 1000 - 1_000))).toBeLessThan(500);
    // A cut falls in the quiet between two stretches of speech.
    let at = 0;
    for (const piece of asr.slice(0, -1)) {
      at += piece.seconds;
      expect((at % (total / times)) / (total / times)).toBeGreaterThan(0.89);
    }
    expect(await scheduled(s.t, "transcripts:generateSummary")).toHaveLength(1);
  });

  test.skipIf(!ffmpeg)("a silent recording writes no line and asks nobody", async () => {
    const s = await seed();
    answer = () => [{ start: 1, end: 5, text: "Thank you." }];
    const call = await recorded(s);
    await call.saved(video("silent", 20, []));
    expect(asr).toHaveLength(0);
    expect(await linesOf(s.t)).toEqual([]);
    expect(await callOf(s.t, call.id)).toMatchObject({ transcribe_status: "done", summary_status: "skipped", last_seq: 0 });
  });

  test.skipIf(!ffmpeg)("one person alone in the call is named; nobody else could have spoken", async () => {
    const s = await seed();
    await s.t.run(async (ctx: any) => {
      for (const m of await ctx.db.query("call_members").collect()) if (String(m.user_id) === String(s.ben)) await ctx.db.delete(m._id);
    });
    answer = () => [{ start: 1, end: 5, text: "Note to self." }];
    const call = await recorded(s);
    await call.saved(video("solo", 10, [[1, 5]]));
    expect(await linesOf(s.t)).toMatchObject([{ speaker_id: String(s.ana), speaker_name: "Ana" }]);
    expect((await callOf(s.t, call.id)).participants).toEqual([{ id: String(s.ana), name: "Ana" }]);
  });

  test.skipIf(!ffmpeg)("a piece that fails is tried again; one that keeps failing says so on the call and ends it once", async () => {
    const s = await seed();
    answer = (n) => (n === 0 ? 503 : [{ start: 1, end: 5, text: "Second time lucky." }]);
    const lucky = await recorded(s);
    await lucky.saved(video("retry", 10, [[1, 5]]));
    expect(await linesOf(s.t)).toMatchObject([{ text: "Second time lucky." }]);
    expect(await callOf(s.t, lucky.id)).toMatchObject({ transcribe_status: "done" });

    const again = await seed();
    asr = [];
    answer = () => 503;
    const lost = await recorded(again);
    await lost.saved(video("lost", 10, [[1, 5]]));
    expect(asr).toHaveLength(READ_TRIES);
    expect(await callOf(again.t, lost.id)).toMatchObject({ transcribe_status: "failed", transcribe_error: expect.stringContaining("503"), summary_status: "skipped" });
    const shown = await again.as(String(again.ana)).query(api.transcripts.webGetCall, { transcript_id: lost.id });
    expect(shown).toMatchObject({ transcribe_status: "failed", transcribe_error: expect.stringContaining("503") });
    expect(await scheduled(again.t, "transcripts:generateSummary")).toHaveLength(1);
  });

  test("a video that never saved, and one that cannot be read, are failures the call shows", async () => {
    const s = await seed();
    const call = await recorded(s);
    await s.t.run(async (ctx: any) => { for (const r of await ctx.db.query("call_recordings").collect()) await ctx.db.patch(r._id, { status: "failed" }); });
    await pass(s.t, call.id);
    expect(await callOf(s.t, call.id)).toMatchObject({ transcribe_status: "failed", transcribe_error: "The recording could not be saved." });

    const other = await seed();
    const broken = await recorded(other);
    await broken.saved(new TextEncoder().encode("not a film at all, only words"));
    expect(await callOf(other.t, broken.id)).toMatchObject({ transcribe_status: "failed", transcribe_error: "not an MP4 or QuickTime file" });
    expect(asr).toHaveLength(0);
  });
});

test.skipIf(!ffmpeg).each([true, false])("a call keeps its privacy setting (private: %p), and who may read it", async (isPrivate) => {
  const s = await seed();
  const { t, room, team } = s;
  const dan = await t.run(async (ctx: any) => {
    const id = await ctx.db.insert("users", { name: "Dan" });
    await ctx.db.insert("team_memberships", { user_id: id, team_id: team, role: "member", joined_at: 1 });
    if (isPrivate) await ctx.db.insert("call_room_state", { room_key: room, team_id: team, locked: true, locked_by: s.ana, private: true, updated_at: 1 });
    return id;
  });
  answer = () => [{ start: 1, end: 5, text: "Between us." }];
  const seen = async (id: string) => {
    const reads = async (who: any) => !!(await s.as(String(who)).query(api.transcripts.webGetCall, { transcript_id: id }).catch(() => null));
    return { private: (await callOf(t, id)).private, ana: await reads(s.ana), dan: await reads(dan), cat: await reads(s.cat) };
  };
  let live: any;
  const call = await recorded(s, { during: async (id) => { live = (await callOf(t, id)).private; } });
  const before = await seen(call.id);
  await call.saved(video(`privacy-${isPrivate}`, 10, [[1, 5]]));
  expect(await linesOf(t)).toHaveLength(1);
  expect(live).toBe(isPrivate || undefined);
  expect(before).toEqual({ private: live, ana: true, dan: false, cat: false });
  expect(await seen(call.id)).toEqual(before);
}, 60_000);

describe("calls the pass leaves alone", () => {
  test.each(Object.keys(ENDINGS))("transcription switched off, even for a moment, however the call ends: %s", async (how) => {
    for (const back of [false, true]) {
      const s = await seed();
      const flip = (off: boolean) => s.as(String(s.ben)).mutation(api.calls.setRoomTranscribeOff, { room_key: s.room, off });
      const call = await recorded(s, { during: async () => { await flip(true); if (back) await flip(false); }, end: ENDINGS[how](s) });
      await call.saved(new TextEncoder().encode("a film"));
      await leftAlone(s, call.id);
      // The next huddle starts with the switch as new: this one kept nothing
      // of it, and is still left alone.
      if (how === "next huddle") expect(await s.t.run((ctx: any) => ctx.db.query("call_room_state").collect())).not.toContainEqual(expect.objectContaining({ transcribe_off_at: expect.any(Number) }));
    }
  });

  test.each(Object.keys(ENDINGS))("a call recorded before this shipped and ended after it, its file saved later still: %s", async (how) => {
    const s = await seed();
    const call = await recorded(s, {
      during: () => s.t.run(async (ctx: any) => { for (const r of await ctx.db.query("call_recordings").collect()) await ctx.db.patch(r._id, { words_readable: undefined }); }),
      end: ENDINGS[how](s),
    });
    await call.saved(new TextEncoder().encode("a film"));
    await s.t.mutation(internal.transcripts.sweepOrphanedLive, {});
    await leftAlone(s, call.id);
  });

  test("a call with live lines, and one nobody recorded", async () => {
    const s = await seed();
    const call = await recorded(s, {
      during: async (id) => {
        await s.as(String(s.ben)).mutation(api.transcripts.start, { room_key: s.room, auto: true });
        await s.as(String(s.ben)).mutation(api.transcripts.appendSegments, { transcript_id: id, segments: [{ speaker_id: String(s.ben), speaker_name: "Ben", text: "Live words.", t0: 0, t1: 900 }] });
      },
    });
    expect((await callOf(s.t, call.id)).transcribe_status).toBeUndefined();
    expect(await linesOf(s.t)).toMatchObject([{ text: "Live words." }]);

    const plain = await seed();
    const { transcript_id } = await plain.as(String(plain.ana)).mutation(api.transcripts.start, { room_key: plain.room, auto: true });
    for (const who of [plain.ana, plain.ben]) await plain.as(String(who)).mutation(api.calls.leaveRoom, { room_key: plain.room, hangup: true });
    await plain.t.run((ctx: any) => ctx.db.patch(transcript_id, { idle_since: Date.now() - 10 * 60_000 }));
    await plain.t.mutation(internal.transcripts.endIdleTranscript, { transcript_id });
    expect((await callOf(plain.t, transcript_id)).transcribe_status).toBeUndefined();
  });

  test("a call that had already ended is never picked up, and no late step writes to one", async () => {
    const s = await seed();
    const call = await recorded(s);
    // As a call from before this shipped stands: ended, filmed, wordless.
    await s.t.run((ctx: any) => ctx.db.patch(call.id, { recorded_words: undefined, transcribe_status: undefined, summary_status: "skipped" }));
    await s.t.mutation(internal.transcripts.endIdleTranscript, { transcript_id: call.id });
    await s.t.mutation(internal.transcripts.sweepOrphanedLive, {});
    await s.t.mutation(internal.recordedWords.next, { transcript_id: call.id, turn: 0 });
    await s.t.mutation(internal.recordedWords.save, { transcript_id: call.id, turn: 0, lines: [{ text: "late", t0: 0, t1: 1 }], frame: null, requested_at: 1 });
    await s.t.mutation(internal.recordedWords.failed, { transcript_id: call.id, turn: 0, error: "late", final: true });
    expect(await linesOf(s.t)).toEqual([]);
    expect(await callOf(s.t, call.id)).not.toHaveProperty("transcribe_status");
  });

  test("a piece saved twice is written once, and a scribe still running cannot add to the ended call", async () => {
    const s = await seed();
    const call = await recorded(s);
    const piece = { transcript_id: call.id, turn: 0, lines: [{ text: "Once.", t0: 0, t1: 900 }], frame: 40, requested_at: 1 };
    await s.t.mutation(internal.recordedWords.save, piece);
    await s.t.mutation(internal.recordedWords.save, piece);
    expect(await linesOf(s.t)).toMatchObject([{ seq: 1, text: "Once." }]);
    await expect(
      s.as(String(s.ana)).mutation(api.transcripts.appendSegments, { transcript_id: call.id, segments: [{ speaker_id: "x", speaker_name: "X", text: "late", t0: 0, t1: 1 }] }),
    ).rejects.toThrow("Transcript has ended");
  });
});
