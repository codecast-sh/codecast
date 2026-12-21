// An agent's face in a call.
//
// A session fed live into a huddle (call_agent_feeds) gets a face: the face
// worker (infra/call-face-worker) joins the room and seats a Tavus face as
// `agent:<conversationId>` (shared agentFaceIdentity). Two modes, one per
// team feature:
//
//   agent_faces     The face says each reply the session posts to the call's
//                   chat, word for word.
//   agent_realtime  The worker also runs a fast live model that hears the
//                   room, sees every shared screen and camera that is on,
//                   and answers at once; the session stays the agent's
//                   working half, handed real work through `ask`, and its
//                   replies reach the model to tell the room in its own
//                   words. Prompt texts: shared huddleVoiceInstructions and
//                   huddleVoiceAskHeader.
//
//   join   LiveKit dispatches the worker into the room, told which session
//          it speaks for, as which face and voice, and in which mode. Two
//          callers race to it on purpose: a client in the call asks at once
//          (ensureFaces), because the scheduler can run minutes behind, and
//          the feed's own scheduled join is the fallback. A dispatch already
//          on its way for the session wins.
//   tell   A reply to a turn someone asked for (a line naming the agent, or
//          work its voice handed over) reaches the worker on the room's data
//          channel. Everything else the session posts stays in the chat: an
//          agent speaks only when spoken to.
//   leave  The worker is told to go, the face is removed from the room, and
//          its dispatch is cleared. Like join, a client in the call does it
//          at once (removeAgent, ensureFaces) and the feed's scheduled leave
//          is the fallback.
//   brief, ask, said (real-time only, over /calls/face): who the voice is,
//          work it hands the session, and what it said, which becomes the
//          transcript's so the record and the session both know it.
//
// The feed row is the face's lifetime: transcripts.syncAgentFeeds joins one
// when it inserts a row and removes it when it deletes one. Off unless the
// team has the feature and FACE_WORKER_SECRET (shared with the worker) is set
// beside the LIVEKIT_* the room needs; otherwise agents in a call stay chat
// only.
import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation } from "./functions";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { agentFaceIdentity, agentSpokenNames, huddleVoiceAskHeader, huddleVoiceInstructions } from "@codecast/shared/contracts";
import { AVATAR_KEYS } from "@codecast/shared/contracts/orgAvatars";
import { characterOf } from "@codecast/shared/contracts/sessionCharacter";
import { spokenAgentLine } from "@codecast/shared/contracts/plainText";
import { signLivekitJwt } from "./lib/livekitJwt";
import { timingSafeEqualHex } from "./lib/hmac";
import { teamHasFeature } from "./lib/teamFeatureGuard";
import { agentLineText, liveTranscriptFor } from "./callChat";
import { writeSegments } from "./transcripts";
import { authorizeRoom } from "./callRooms";
import { featureVendorRefusal } from "./lib/vendorGuard";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";

// The name the worker registers under, and the data topic it listens on.
export const FACE_HOST_AGENT = "codecast-face";
export const FACE_TOPIC = "codecast.face";
// Tavus stock faces on Phoenix-4.5, its real-time model, each with the live
// model's voice that suits it. Photoreal only: Tavus's stylized 3D faces
// (STYLIZED_FACES) read as cartoons in a work call.
const FACES: readonly { face: string; voice: string }[] = [
  { face: "rc8992fe8e8e", voice: "marin" }, // Brooke
  { face: "rcf10ec292c1", voice: "cedar" }, // Dominic
  { face: "rc39f215e8cb", voice: "cedar" }, // Daniel
  { face: "rc9cff32ceba", voice: "marin" }, // Anna
  { face: "rbb3ca3630f7", voice: "cedar" }, // Charlie
  { face: "r3f4182ef554", voice: "cedar" }, // Lucas
  { face: "r0df0ace1c0a", voice: "cedar" }, // Zane
  { face: "rccbeedfc684", voice: "cedar" }, // Darius
  { face: "r5ad3b1690f0", voice: "marin" }, // Ivy
  { face: "r1ce7f5b22d4", voice: "marin" }, // Maya
  { face: "rbb3d627a705", voice: "cedar" }, // Mateo
  { face: "r4dc9377a68e", voice: "marin" }, // Priya
];
// Dr. Paws, Evan, Mr. Edward, Mrs. Hart.
export const STYLIZED_FACES = ["r21a52c53fa4", "refaf3628ea7", "rc36bdce7740", "rc4492899eda"];
export const FACE_IDS = FACES.map((f) => f.face);
// The session replies the voice is briefed with, and how long a told reply may be.
const BRIEF_REPLIES = 3;
const TELL_MAX = 2000;

type FaceConfig = { secret: string; lkUrl: string; lkKey: string; lkSecret: string };

function faceConfig(): FaceConfig | null {
  const secret = process.env.FACE_WORKER_SECRET;
  const lkUrl = process.env.LIVEKIT_URL;
  const lkKey = process.env.LIVEKIT_API_KEY;
  const lkSecret = process.env.LIVEKIT_API_SECRET;
  if (!secret || !lkUrl || !lkKey || !lkSecret) return null;
  return { secret, lkUrl, lkKey, lkSecret };
}

/** How an agent shows up in this team's calls: not at all, as a face, or as
 *  a face with a live model behind it. A face is Tavus (it speaks the
 *  session's replies), the live model is OpenAI's realtime voice (it hears
 *  the room), so a regulated team gets each only once its vendor has a BAA
 *  (lib/vendorGuard). */
export async function faceMode(ctx: any, teamId: Id<"teams"> | null | undefined): Promise<"off" | "face" | "realtime"> {
  if (!faceConfig() || !(await teamHasFeature(ctx, teamId, "agent_faces"))) return "off";
  if (await featureVendorRefusal(ctx, teamId, "agent_faces")) return "off";
  if (!(await teamHasFeature(ctx, teamId, "agent_realtime"))) return "face";
  return (await featureVendorRefusal(ctx, teamId, "agent_realtime")) ? "face" : "realtime";
}

/** One agent's mode: its team's, unless whoever added it left the avatar out. */
function feedFaceMode(ctx: any, feed: Pick<Doc<"call_agent_feeds">, "team_id" | "face">): Promise<"off" | "face" | "realtime"> {
  return feed.face === false ? Promise.resolve("off") : faceMode(ctx, feed.team_id);
}

/** A face follows the agent's character, so it looks and sounds the same in
 *  every call, and agents a room tells apart by character it tells apart by face. */
export function faceForAvatar(avatar: string): { face: string; voice: string } {
  const i = Math.max(0, (AVATAR_KEYS as readonly string[]).indexOf(avatar));
  return FACES[i % FACES.length];
}

/** From a mutation that just inserted a feed row, or turned its face on. */
export async function scheduleFaceJoin(ctx: any, feed: Doc<"call_agent_feeds">): Promise<void> {
  const mode = await feedFaceMode(ctx, feed);
  if (mode === "off") return;
  await ctx.scheduler.runAfter(0, internal.callFace.join, { feed_id: feed._id, realtime: mode === "realtime" });
}

/** From a mutation deleting a feed row: its voice leaves with it. */
export async function scheduleFaceLeave(ctx: any, feed: Doc<"call_agent_feeds">): Promise<void> {
  if (!faceConfig()) return;
  await ctx.scheduler.runAfter(0, internal.callFace.leave, {
    room_key: feed.room_key,
    conversation_id: feed.conversation_id,
  });
}

/** From the mirror, for the replies it just posted to the room's chat. */
export async function scheduleFaceTell(ctx: any, feed: Doc<"call_agent_feeds">, replies: string[]): Promise<void> {
  if (feed.muted || (await feedFaceMode(ctx, feed)) === "off") return;
  const text = spokenAgentLine(replies.join("\n\n")).slice(0, TELL_MAX);
  if (!text) return;
  await ctx.scheduler.runAfter(0, internal.callFace.tell, {
    room_key: feed.room_key,
    conversation_id: feed.conversation_id,
    text,
  });
}

/** The live feed of this session in this room, or null: every worker request
 *  is checked against it, so a voice can only reach its own session, while
 *  its huddle runs, in a team with real-time agents on. */
async function liveFeed(ctx: any, conversationId: string, roomKey: string): Promise<Doc<"call_agent_feeds"> | null> {
  const id = ctx.db.normalizeId("conversations", conversationId);
  if (!id) return null;
  const feed: Doc<"call_agent_feeds"> | null = await ctx.db
    .query("call_agent_feeds")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", id))
    .first();
  if (!feed || feed.room_key !== roomKey || (await feedFaceMode(ctx, feed)) !== "realtime") return null;
  const t = await ctx.db.get(feed.transcript_id);
  return t?.status === "live" ? feed : null;
}

async function characterFor(ctx: any, conversationId: Id<"conversations">) {
  const conv: Doc<"conversations"> | null = await ctx.db.get(conversationId);
  if (!conv) return null;
  return { conv, character: characterOf({ _id: String(conv._id), character_avatar: conv.character_avatar, character_name: conv.character_name }) };
}

export const feedForFace = internalQuery({
  args: { feed_id: v.id("call_agent_feeds") },
  handler: async (ctx, args) => {
    const feed = await ctx.db.get(args.feed_id);
    // Its avatar was turned off before the join ran.
    if (!feed || feed.face === false) return null;
    const who = await characterFor(ctx, feed.conversation_id);
    if (!who) return null;
    return { room_key: feed.room_key, conversation_id: String(feed.conversation_id), name: who.character.name, avatar: who.character.avatar, muted: !!feed.muted };
  },
});

export const brief = internalQuery({
  args: { conversation_id: v.string(), room_key: v.string() },
  handler: async (ctx, args) => {
    const feed = await liveFeed(ctx, args.conversation_id, args.room_key);
    if (!feed) return null;
    const who = await characterFor(ctx, feed.conversation_id);
    if (!who) return null;
    const recent = (
      await ctx.db
        .query("messages")
        .withIndex("by_conversation_role_timestamp", (q) => q.eq("conversation_id", feed.conversation_id).eq("role", "assistant"))
        .order("desc")
        .take(20)
    )
      .map((m) => spokenAgentLine(agentLineText(m)))
      .filter(Boolean)
      .slice(0, BRIEF_REPLIES)
      .reverse();
    const name = who.character.name;
    return {
      name,
      spoken_names: agentSpokenNames({ name, agentType: who.conv.agent_type }),
      instructions: huddleVoiceInstructions({ name, title: who.conv.title || "agent session", recent }),
    };
  },
});

export const ask = internalMutation({
  args: { conversation_id: v.string(), room_key: v.string(), text: v.string(), speaker: v.optional(v.string()) },
  handler: async (ctx, args): Promise<boolean> => {
    const feed = await liveFeed(ctx, args.conversation_id, args.room_key);
    const who = feed && (await characterFor(ctx, feed.conversation_id));
    if (!feed || !who) return false;
    await ctx.db.patch(feed._id, { addressed_at: Date.now() });
    await ctx.scheduler.runAfter(0, internal.transcripts.deliverToSession, {
      as_user: feed.added_by,
      to: String(feed.conversation_id),
      body: `${huddleVoiceAskHeader(who.character.name, args.speaker ?? null)}\n\n${args.text}`,
    });
    return true;
  },
});

export const said = internalMutation({
  args: { conversation_id: v.string(), room_key: v.string(), text: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const feed = await liveFeed(ctx, args.conversation_id, args.room_key);
    const who = feed && (await characterFor(ctx, feed.conversation_id));
    const t = feed && (await liveTranscriptFor(ctx, feed.room_key));
    if (!feed || !who || !t) return false;
    const end = Date.now() - t.started_at;
    await writeSegments(ctx, t, [
      { speaker_id: agentFaceIdentity(args.conversation_id), speaker_name: `${who.character.name} (voice)`, text: args.text, t0: end, t1: end },
    ]);
    return true;
  },
});

/** The worker's one endpoint (/calls/face): a bearer of FACE_WORKER_SECRET, one op per call. */
export async function handleFaceRequest(ctx: { runQuery: any; runMutation: any }, request: Request): Promise<Response> {
  const cfg = faceConfig();
  if (!cfg) return new Response("not configured", { status: 500 });
  const bearer = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  if (!timingSafeEqualHex(bearer, cfg.secret)) return new Response("unauthorized", { status: 401 });
  const body = (await request.json().catch(() => null)) as Record<string, string> | null;
  const base = { conversation_id: String(body?.conversation_id ?? ""), room_key: String(body?.room_key ?? "") };
  const text = String(body?.text ?? "").trim();
  let out: unknown;
  if (body?.op === "brief") out = await ctx.runQuery(internal.callFace.brief, base);
  else if (body?.op === "ask" && text) out = await ctx.runMutation(internal.callFace.ask, { ...base, text, speaker: body.speaker || undefined });
  else if (body?.op === "said" && text) out = await ctx.runMutation(internal.callFace.said, { ...base, text });
  else return new Response("bad request", { status: 400 });
  return Response.json(out ?? null);
}

/** LiveKit's server API (Twirp over JSON), as an admin of one room. */
async function livekit(cfg: FaceConfig, room: string, method: string, body: unknown, okStatuses: number[] = []): Promise<any> {
  const admin = await signLivekitJwt({
    apiKey: cfg.lkKey,
    apiSecret: cfg.lkSecret,
    identity: "codecast-server",
    name: "codecast",
    room,
    grant: { roomAdmin: true },
    ttlSeconds: 60,
  });
  const res = await fetch(`${cfg.lkUrl.replace(/^ws/, "http")}/twirp/livekit.${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) throw new Error(`LiveKit ${method}: ${res.status} ${text.slice(0, 300)}`);
  return res.ok && text ? JSON.parse(text) : null;
}

type FaceFeed = { room_key: string; conversation_id: string; name: string; avatar: string; muted?: boolean };

/** A dispatch that has not finished: none of its jobs ended yet. LiveKit
 *  names a job's status as a word or, with defaults left out, not at all. */
function dispatchAlive(d: { state?: { jobs?: { state?: { status?: string | number } }[] } }): boolean {
  const jobs = d.state?.jobs ?? [];
  const live = (status: string | number | undefined) => !status || status === "JS_PENDING" || status === "JS_RUNNING" || status === 1;
  return jobs.length === 0 || jobs.some((j) => live(j.state?.status));
}

type FaceDispatch = { id: string; conversation_id: string | undefined; alive: boolean };

/** The face worker's dispatches in a room, each with the session it speaks for. */
async function faceDispatches(cfg: FaceConfig, room: string): Promise<FaceDispatch[]> {
  const listed = await livekit(cfg, room, "AgentDispatchService/ListDispatch", { room }, [404]);
  // LiveKit answers in snake_case; the camelCase reading keeps a server that
  // answers in protobuf's other JSON spelling from going unseen.
  const out: FaceDispatch[] = [];
  for (const d of listed?.agent_dispatches ?? listed?.agentDispatches ?? []) {
    if ((d.agent_name ?? d.agentName) !== FACE_HOST_AGENT) continue;
    let meta: { conversation_id?: string } = {};
    try {
      meta = JSON.parse(d.metadata || "{}");
    } catch {}
    out.push({ id: d.id, conversation_id: meta.conversation_id, alive: dispatchAlive(d) });
  }
  return out;
}

/** Send the worker in for this session's face, unless a dispatch for it is
 *  already on its way or running. A finished one (the face left, or never
 *  came) is cleared so a new one can go. True when it dispatched. */
export async function dispatchFace(cfg: FaceConfig, feed: FaceFeed, realtime: boolean, listed?: FaceDispatch[]): Promise<boolean> {
  for (const d of listed ?? (await faceDispatches(cfg, feed.room_key))) {
    if (d.conversation_id !== feed.conversation_id) continue;
    if (d.alive) return false;
    await livekit(cfg, feed.room_key, "AgentDispatchService/DeleteDispatch", { dispatchId: d.id, room: feed.room_key }, [404]);
  }
  await livekit(cfg, feed.room_key, "AgentDispatchService/CreateDispatch", {
    room: feed.room_key,
    agentName: FACE_HOST_AGENT,
    metadata: JSON.stringify({ conversation_id: feed.conversation_id, name: feed.name, ...faceForAvatar(feed.avatar), realtime, muted: !!feed.muted }),
  });
  return true;
}

/** Take an agent out of the room now: its worker is told to leave (the only
 *  way out for a voice with no face), its face is put out, and its dispatches
 *  are cleared so nothing seats it again. Already gone is the outcome wanted. */
async function removeFace(cfg: FaceConfig, room: string, conversationId: string, listed?: FaceDispatch[]): Promise<void> {
  await sendFaceData(cfg, room, { conversation_id: conversationId, kind: "leave" });
  await livekit(cfg, room, "RoomService/RemoveParticipant", { room, identity: agentFaceIdentity(conversationId) }, [404]);
  for (const d of listed ?? (await faceDispatches(cfg, room))) {
    if (d.conversation_id === conversationId) {
      await livekit(cfg, room, "AgentDispatchService/DeleteDispatch", { dispatchId: d.id, room }, [404]);
    }
  }
}

type FaceMessageKind = "reply" | "leave" | "mute" | "unmute";

/** A message for the face worker on the room's data channel (worker.mjs onFaceMessage). */
async function sendFaceData(cfg: FaceConfig, room: string, msg: { conversation_id: string; kind: FaceMessageKind; text?: string }): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(msg));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  await livekit(cfg, room, "RoomService/SendData", { room, data: btoa(bin), kind: "RELIABLE", topic: FACE_TOPIC }, [404]);
}

export const join = internalAction({
  args: { feed_id: v.id("call_agent_feeds"), realtime: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<void> => {
    const cfg = faceConfig();
    if (!cfg) return;
    const feed = await ctx.runQuery(internal.callFace.feedForFace, { feed_id: args.feed_id });
    if (!feed) return;
    await dispatchFace(cfg, feed, args.realtime === true);
  },
});

/** The faces this caller's call should have: every live feed of the room
 *  they may be in, when their team has faces on. Null for a caller who may
 *  not act on the room at all. */
export const facesForRoom = internalQuery({
  args: { room_key: v.string() },
  handler: async (ctx, args): Promise<(FaceFeed & { realtime: boolean })[] | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    if (!(await authorizeRoom(ctx, userId, args.room_key)).ok) return null;
    const t = await liveTranscriptFor(ctx, args.room_key);
    const mode = t ? await faceMode(ctx, t.team_id) : "off";
    if (!t || mode === "off") return [];
    const feeds: Doc<"call_agent_feeds">[] = await ctx.db
      .query("call_agent_feeds")
      .withIndex("by_transcript", (q) => q.eq("transcript_id", t._id))
      .collect();
    const out: (FaceFeed & { realtime: boolean })[] = [];
    for (const feed of feeds) {
      if (feed.face === false) continue;
      const who = await characterFor(ctx, feed.conversation_id);
      if (who) out.push({ room_key: feed.room_key, conversation_id: String(feed.conversation_id), name: who.character.name, avatar: who.character.avatar, muted: !!feed.muted, realtime: mode === "realtime" });
    }
    return out;
  },
});

/** From a client in the call, whenever the agents in the room change: make
 *  the room's faces match its feeds now rather than when the scheduler gets
 *  to it, seating each fed agent and taking out each one no longer fed. */
export const ensureFaces = action({
  args: { room_key: v.string() },
  handler: async (ctx, args): Promise<number> => {
    const cfg = faceConfig();
    if (!cfg) return 0;
    const feeds = await ctx.runQuery(internal.callFace.facesForRoom, { room_key: args.room_key });
    if (!feeds) return 0;
    const listed = await faceDispatches(cfg, args.room_key);
    const fed = new Set(feeds.map((f) => f.conversation_id));
    for (const d of listed) {
      if (d.alive && d.conversation_id && !fed.has(d.conversation_id)) await removeFace(cfg, args.room_key, d.conversation_id, listed);
    }
    let sent = 0;
    for (const feed of feeds) if (await dispatchFace(cfg, feed, feed.realtime, listed)) sent++;
    return sent;
  },
});

/** Put an agent out of the call, from anyone in it: its feed ends (the
 *  thread says it left) and its face and voice leave in this same request. */
export const removeAgent = action({
  args: { room_key: v.string(), conversation_id: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    await ctx.runMutation(internal.transcripts.removeAgentFromRoom, { user_id: userId, room_key: args.room_key, conversation_id: args.conversation_id });
    const cfg = faceConfig();
    if (cfg) await removeFace(cfg, args.room_key, args.conversation_id);
  },
});

/** Mute or unmute an agent's voice, from anyone in the call: it stops talking
 *  at once and says nothing, named or not, while it keeps hearing the room
 *  and working through its session. The feed row holds it, so a face seated
 *  later starts muted (dispatch metadata). Behind the team's agent_mute. */
export const setAgentMuted = mutation({
  args: { room_key: v.string(), conversation_id: v.string(), muted: v.boolean() },
  handler: async (ctx, args): Promise<void> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    if (!(await authorizeRoom(ctx, userId, args.room_key)).ok) throw new Error("Not in this room");
    const conv = await findConversationByAnyRefWhere(ctx, args.conversation_id, () => true);
    const feed = conv
      ? await ctx.db.query("call_agent_feeds").withIndex("by_conversation", (q) => q.eq("conversation_id", conv._id as Id<"conversations">)).first()
      : null;
    // Already out of the call: nothing left to mute.
    if (!feed || feed.room_key !== args.room_key) return;
    if (!(await teamHasFeature(ctx, feed.team_id, "agent_mute"))) throw new Error("Muting agents is not on for this team");
    if (!!feed.muted === args.muted) return;
    await ctx.db.patch(feed._id, { muted: args.muted || undefined });
    await ctx.scheduler.runAfter(0, internal.callFace.sendMute, { room_key: feed.room_key, conversation_id: String(feed.conversation_id), muted: args.muted });
  },
});

export const sendMute = internalAction({
  args: { room_key: v.string(), conversation_id: v.string(), muted: v.boolean() },
  handler: async (_ctx, args): Promise<void> => {
    const cfg = faceConfig();
    if (!cfg) return;
    await sendFaceData(cfg, args.room_key, { conversation_id: args.conversation_id, kind: args.muted ? "mute" : "unmute" });
  },
});

export const tell = internalAction({
  args: { room_key: v.string(), conversation_id: v.id("conversations"), text: v.string() },
  handler: async (_ctx, args): Promise<void> => {
    const cfg = faceConfig();
    if (!cfg) return;
    await sendFaceData(cfg, args.room_key, { conversation_id: args.conversation_id, kind: "reply", text: args.text });
  },
});

/** Is this session fed live into this room right now, with its face on? A
 *  feed whose avatar was switched off keeps the agent in the room but must
 *  lose the face and voice, so it answers no. */
export const fedNow = internalQuery({
  args: { room_key: v.string(), conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<boolean> => {
    const feed = await ctx.db
      .query("call_agent_feeds")
      .withIndex("by_conversation", (q) => q.eq("conversation_id", args.conversation_id))
      .first();
    return !!feed && feed.room_key === args.room_key && feed.face !== false;
  },
});

export const leave = internalAction({
  args: { room_key: v.string(), conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<void> => {
    const cfg = faceConfig();
    if (!cfg) return;
    // A room is reused call after call: a leave for the last call's feed that
    // runs after the next call fed the session again must not take its face.
    if (await ctx.runQuery(internal.callFace.fedNow, args)) return;
    await removeFace(cfg, args.room_key, String(args.conversation_id));
  },
});
