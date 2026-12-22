// The server reserves an ordinary huddle on join. A worker claims the
// reservation and listens to microphones only. A failed start or a lost
// worker reopens the same record for the existing clients.
import { flushDue } from "@codecast/shared/contracts/scribePacing";
import { isUnexpectedTranscript, unionTranscribeLanguages } from "@codecast/shared/contracts";
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { isRoomTranscribeOff, liveMembers } from "./callRooms";
import { admittedGuests, projectGuest } from "./callGuests";
import { liveTranscriptFor } from "./callChat";
import { beginCallRecord, claimRollingSummary, ensureOwnRoute, writeSegments } from "./transcripts";
import { livekitConfigFromEnv } from "./lib/livekitServer";
import { signLivekitJwt } from "./lib/livekitJwt";
import { timingSafeEqualHex } from "./lib/hmac";
import { vendorRefusalFromDb } from "./lib/vendorGuard";
import { transcribeAudio } from "./lib/recordingTranscription";

const LEASE = 12_000;
const FINISH_MS = 25_000;
type Call = Id<"transcripts">;
type Job = Doc<"call_scribes">;
const jobFor = (ctx: QueryCtx, id: Call) => ctx.db.query("call_scribes")
  .withIndex("by_transcript", q => q.eq("transcript_id", id)).unique();

export async function serverOwns(ctx: QueryCtx, id: Call) {
  return !!(await jobFor(ctx, id));
}

async function seats(ctx: QueryCtx, room: string) {
  return liveMembers(await ctx.db.query("call_members").withIndex("by_room", q => q.eq("room_key", room)).collect(), Date.now());
}

export async function reserveScribe(ctx: MutationCtx, room: string, teamId: Id<"teams">, userId: Id<"users">) {
  if (!process.env.CALL_SCRIBE_SECRET || !process.env.OPENAI_API_KEY || !livekitConfigFromEnv()) return;
  if (!room.startsWith("dm:") && !room.startsWith("channel:")) return;
  const members = await seats(ctx, room);
  if (members.length < 2 || !members.some(m => m.user_id === userId) || await isRoomTranscribeOff(ctx, room)) return;
  const live = await liveTranscriptFor(ctx, room);
  if (live && (!live.scribe_open || live.team_id !== teamId || await serverOwns(ctx, live._id))) return;
  if (await vendorRefusalFromDb(ctx, { workspace: `team:${teamId}` }, "openai")) return;
  const id = live?._id ?? await beginCallRecord(ctx, { roomKey: room, teamId, userId, routes: [], announce: false });
  if (live) {
    await ensureOwnRoute(ctx, live, userId);
    await ctx.db.patch(id, { scribe_open: undefined, scribe_beat_at: Date.now() });
  }
  const job = await ctx.db.insert("call_scribes", { transcript_id: id, roster: [], expires: Date.now() + LEASE });
  await ctx.scheduler.runAfter(LEASE, internal.callScribe.expire, { job });
}

async function release(ctx: MutationCtx, job: Job) {
  await ctx.db.delete(job._id);
  const t = await ctx.db.get(job.transcript_id);
  if (t?.status === "live") await ctx.db.patch(t._id, { scribe_open: true });
}

export async function releaseScribe(ctx: MutationCtx, id: Call) {
  const job = await jobFor(ctx, id);
  if (job) await release(ctx, job);
}

export const expire = internalMutation({
  args: { job: v.id("call_scribes") },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.job);
    if (!job) return;
    const remaining = job.expires - Date.now();
    if (remaining <= 0) return release(ctx, job);
    await ctx.scheduler.runAfter(remaining, internal.callScribe.expire, args);
  },
});

async function authorized(ctx: QueryCtx, job: Job) {
  if (job.expires <= Date.now()) return null;
  const t = await ctx.db.get(job.transcript_id);
  if (!t || t.status !== "live" || await isRoomTranscribeOff(ctx, t.room_key)) return null;
  if (await vendorRefusalFromDb(ctx, { workspace: `team:${t.team_id}` }, "openai")) return null;
  return t;
}

export const sync = internalMutation({
  args: { worker: v.string(), connected: v.array(v.id("call_scribes")), failed: v.array(v.id("call_scribes")),
    quiet: v.optional(v.array(v.object({ job: v.id("call_scribes"), ms: v.number() }))),
  },
  handler: async (ctx, args) => {
    const jobs = [];
    for (const job of await ctx.db.query("call_scribes").collect()) {
      if (job.worker && job.worker !== args.worker) continue;
      const t = await authorized(ctx, job);
      if (!t || args.failed.includes(job._id)) {
        await release(ctx, job);
        continue;
      }
      const members = await seats(ctx, t.room_key);
      const roster: Job["roster"] = members.map(m => ({ id: String(m.user_id), name: m.user_name }));
      for (const guest of await admittedGuests(ctx, t.room_key, Date.now())) {
        roster.push({ id: projectGuest(guest).identity, name: guest.name });
      }
      const present = roster.map(m => m.id);
      // Speech captured before hangup can still be in flight. Never subscribe
      // to departed members, and invalidate the entire job on an opt-out.
      for (const prior of job.roster) {
        if (present.includes(prior.id)) continue;
        const left = prior.left ?? Date.now();
        if (Date.now() - left < FINISH_MS) roster.push({ ...prior, left });
      }
      if (JSON.stringify(job.roster) !== JSON.stringify(roster)) await ctx.db.patch(job._id, { roster });
      if (!roster.length) {
        await release(ctx, job);
        continue;
      }
      const connected = args.connected.includes(job._id);
      if (!job.worker) await ctx.db.patch(job._id, { worker: args.worker });
      const now = Date.now();
      let expires = job.expires;
      if (connected && expires - now < LEASE / 2) {
        expires = now + LEASE;
        await ctx.db.patch(job._id, { expires });
        await ctx.db.patch(t._id, { scribe_beat_at: Date.now() });
      }
      const quietForMs = args.quiet?.find(q => q.job === job._id)?.ms ?? null;
      // Session routes apply their own busy checks in deliverRoutes.
      if (connected && job.pending_since !== undefined && flushDue({
        sinceFlushMs: now - (job.flushed_at ?? 0), heldForMs: now - job.pending_since,
        quietForMs, anySpeaking: quietForMs === 0, busy: false, addressed: false,
      })) {
        await ctx.db.patch(job._id, { flushed_at: now, pending_since: undefined });
        await ctx.scheduler.runAfter(0, internal.transcripts.deliverRoutes, {
          transcript_id: t._id, include_after_routes: false, reason: "flush",
        });
      }
      jobs.push({ job: job._id, remaining: expires - now, room: t.room_key, elapsed: Date.now() - t.started_at,
        members: present, connected });
    }
    return jobs;
  },
});

const turn = { job: v.id("call_scribes"), worker: v.string(), speaker: v.string(), seq: v.number() };
async function accept(ctx: QueryCtx, args: { job: Job["_id"]; worker: string; speaker: string; seq: number }) {
  const job = await ctx.db.get(args.job);
  if (!job || job.worker !== args.worker || args.seq <= (job.last_turn ?? 0)) return null;
  const t = await authorized(ctx, job);
  if (!t) return null;
  const member = job.roster.find(m => m.id === args.speaker && (!m.left || Date.now() - m.left < FINISH_MS));
  return member ? { t, member, job } : null;
}

export const checkTurn = internalQuery({
  args: turn,
  handler: async (ctx, args) => {
    const allowed = await accept(ctx, args);
    if (!allowed) return null;
    const members = await seats(ctx, allowed.t.room_key);
    return { id: allowed.t._id, languages: unionTranscribeLanguages(...members.map(m => m.languages)) };
  },
});

export const save = internalMutation({
  args: { ...turn, start: v.number(), lines: v.array(v.object({ text: v.string(), t0: v.number(), t1: v.number() })) },
  handler: async (ctx, args) => {
    const allowed = await accept(ctx, args);
    if (!allowed) return false;
    const { t, member } = allowed;
    await ctx.db.patch(args.job, {
      last_turn: args.seq,
      pending_since: allowed.job.pending_since ?? (args.lines.length ? Date.now() : undefined),
    });
    if (!args.lines.length) return true;
    await writeSegments(ctx, t, args.lines.map(l => ({
      speaker_id: args.speaker, speaker_name: member.name, text: l.text,
      t0: args.start + l.t0, t1: args.start + l.t1,
    })));
    await claimRollingSummary(ctx, t, Date.now());
    return true;
  },
});

// Realtime supports regional Chinese tags and three-letter language codes.
// Whisper accepts ISO 639-1 hints. Preserve the original list for filtering.
function whisperLanguage(languages: string[]) {
  const codes = new Set(languages.map(code => code.startsWith("zh-") ? "zh" : code));
  const [language] = codes;
  return codes.size === 1 && language?.length === 2 ? language : undefined;
}

export async function handleScribe(ctx: ActionCtx, request: Request): Promise<Response> {
  const secret = process.env.CALL_SCRIBE_SECRET;
  const cfg = livekitConfigFromEnv();
  if (!secret || !cfg || !timingSafeEqualHex(request.headers.get("authorization") ?? "", "Bearer " + secret))
    return new Response(null, { status: 401 });
  const worker = request.headers.get("x-worker");
  if (!worker) return new Response(null, { status: 400 });
  const header = request.headers.get("x-turn");
  if (!header) {
    const { connected, failed, quiet } = await request.json();
    const jobs = await ctx.runMutation(internal.callScribe.sync, { worker, connected, failed, quiet });
    return Response.json(await Promise.all(jobs.map(async j => ({
      ...j, url: cfg.url,
      token: j.connected ? undefined : await signLivekitJwt({
        ...cfg, room: j.room, name: "Transcription", identity: "agent-scribe-" + j.job, ttlSeconds: 30,
        grant: { roomJoin: true, hidden: true, canSubscribe: true, canPublish: false, canPublishData: false },
      }),
    }))));
  }
  const { job, speaker, seq, start } = JSON.parse(header);
  const args = { job, speaker, seq, worker };
  const grant = await ctx.runQuery(internal.callScribe.checkTurn, args);
  if (!grant) return Response.json(false);
  const { id, languages } = grant;
  const audio = await request.blob();
  if (audio.size > 1_000_000 || !Number.isFinite(start) || start < 0) return new Response(null, { status: 400 });
  const lines = await transcribeAudio({ ctx, scope: { row: { table: "transcripts", id } } },
    audio, "turn.wav", Math.round((audio.size - 44) / 48), whisperLanguage(languages));
  return Response.json(await ctx.runMutation(internal.callScribe.save, {
    ...args, start, lines: lines.filter(l => !isUnexpectedTranscript(l.text, languages)).map(({ text, t0, t1 }) => ({ text, t0, t1 })),
  }));
}
