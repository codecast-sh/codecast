// Dictation: a person's speech streamed into a text box. The browser streams
// audio straight to OpenAI's realtime recognizer on a short-lived client
// secret minted here, closes its own turns, and writes the words into the box.
// Nothing about the audio or the words reaches this server.
//
// The switch is `users.dictation_enabled`, off until the person turns it on.
//
// Read aloud lives here too: the same vendor path in the other direction. Its
// switch is `users.read_aloud` ("on": the action on a reply), off until the
// person turns it on, and `users.read_aloud_replies` ("on": a finished reply is
// also read as it arrives, only while read_aloud is on). The audio is made from a STORED message the caller may
// read, never from text a client sends, and is returned, not kept.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { action, internalMutation, internalQuery, mutation } from "./functions";
import { internal } from "./_generated/api";
import { asrTranscriptionSession, LIVE_TRANSCRIBE_MODEL, normalizeTranscribeLanguages } from "@codecast/shared/contracts";
import { workspaceKey } from "./lib/access";
import { requireUser } from "./lib/requireUser";
import { vendorRefusalFromDb } from "./lib/vendorGuard";
import { mintRealtimeSecret } from "./lib/realtimeMint";
import { openaiFetch } from "./lib/openai";
import { checkConversationAccess } from "./privacy";
import { checkRateLimit, RateLimitError } from "./rateLimit";
import { DICTATION_START_FAILED } from "@codecast/shared/contracts/dictation";
import { readAloudChunks, type ReadAloudRefusal, type SpeakChunkResult } from "@codecast/shared/contracts/readAloud";
import { spokenEnd } from "@codecast/shared/contracts/readAloudPlayer";

/** What the mic says when OpenAI refuses or fails a mint. */
export { DICTATION_START_FAILED };

type DictationGrant = { enabled: boolean; workspace: string; refusal: string | null };
type DictationToken = { client_secret: string; model: string; languages: string[] } | { error: string };

/** The Settings switch; each person sets only their own. */
export const setDictationEnabled = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    await ctx.db.patch(userId, { dictation_enabled: args.enabled });
  },
});

/** The same switch for one named person, run by hand to turn it on for them
 *  (`run.sh dictation:setDictationEnabledFor`). */
export const setDictationEnabledFor = internalMutation({
  args: { user_id: v.id("users"), enabled: v.boolean() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.user_id, { dictation_enabled: args.enabled });
  },
});

/** Whether the caller may dictate, and the workspace the mint answers to.
 *  A text box can belong to any of the person's teams (a task opened from a
 *  link, a comment in another team's channel), and the mint cannot tell which,
 *  so the audio is refused when ANY team they belong to may not send content
 *  to OpenAI. Null when signed out. */
export const authForDictation = internalQuery({
  args: {},
  handler: async (ctx): Promise<DictationGrant | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const user = await ctx.db.get(userId);
    if (!user) return null;
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    const workspaces = [
      ...memberships.map((m) => workspaceKey({ type: "team", teamId: m.team_id })),
      workspaceKey({ type: "personal", userId }),
    ];
    // Dictation streams the person's speech to OpenAI: a regulated team's only once it has a BAA.
    let refusal: string | null = null;
    for (const workspace of workspaces) {
      refusal = await vendorRefusalFromDb(ctx, { workspace }, "openai");
      if (refusal) break;
    }
    return { enabled: user.dictation_enabled === true, workspace: workspaces[workspaces.length - 1]!, refusal };
  },
});

/** A client secret for one dictation recognizer (the client-turn session),
 *  or the one line the mic shows when it may not have one. */
export const mintDictationToken = action({
  args: { languages: v.optional(v.array(v.string())) },
  handler: async (ctx, args): Promise<DictationToken> => {
    const grant: DictationGrant | null = await ctx.runQuery(internal.dictation.authForDictation, {});
    if (!grant) return { error: "Not signed in" };
    if (!grant.enabled) return { error: "Dictation is off" };
    if (grant.refusal) return { error: grant.refusal };
    if (!process.env.OPENAI_API_KEY) return { error: "Transcription is not configured" };
    const model = LIVE_TRANSCRIBE_MODEL;
    let languages = normalizeTranscribeLanguages(args.languages ?? []);
    let minted = await mintRealtimeSecret(ctx, grant.workspace, asrTranscriptionSession(model, languages), "dictation");
    // One unsupported language code rejects the whole session (a 400): retry
    // unconstrained. An outage or a quota error is not retried.
    if ("error" in minted && languages.length && minted.error.includes("(400)")) {
      languages = [];
      minted = await mintRealtimeSecret(ctx, grant.workspace, asrTranscriptionSession(model, languages), "dictation");
    }
    // OpenAI's own words (status, quota text) are in the server log; the mic
    // shows one plain line a person can act on.
    if ("error" in minted) return { error: DICTATION_START_FAILED };
    return { client_secret: minted.client_secret, model, languages };
  },
});

/** Settings › Voice: Read aloud (the action on a reply). Off clears the field, and Read new replies with it. */
export const setReadAloud = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    await ctx.db.patch(userId, args.enabled ? { read_aloud: "on" } : { read_aloud: undefined, read_aloud_replies: undefined });
  },
});

/** Settings › Voice: Read new replies. It rests on Read aloud, so it can only be turned on while that is on. */
export const setReadAloudReplies = mutation({
  args: { enabled: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    if (args.enabled && !(await ctx.db.get(userId))?.read_aloud) throw new Error("Turn on Read aloud first");
    await ctx.db.patch(userId, { read_aloud_replies: args.enabled ? "on" : undefined });
  },
});

const READ_ALOUD_MODEL = "gpt-4o-mini-tts";
const READ_ALOUD_VOICE = "alloy";
const READ_ALOUD_MIME = "audio/mpeg";
/** Chunks of speech one person may have made in a day. A chunk is up to 1200
 *  characters, about a minute of speech, so this is roughly 200 replies: more
 *  than an ordinary heavy day reads, and a ceiling on what a runaway loop can spend. */
export const READ_ALOUD_CHUNKS_PER_DAY = 500;
const READ_ALOUD_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A clip larger than this is a vendor fault, not a reply (Convex returns at most 8 MiB). */
const READ_ALOUD_MAX_BYTES = 6 * 1024 * 1024;

const READ_ALOUD_LINES: Record<ReadAloudRefusal, string> = {
  signed_out: "Not signed in",
  off: "Read aloud is off",
  denied: "Can't read this message",
  empty: "Nothing to read in this message",
  encrypted: "This message is encrypted",
  refused: "Read aloud isn't available for this team",
  unconfigured: "Read aloud is not configured",
  failed: "Read aloud failed",
  limited: "Read aloud limit reached for today",
};
type SpeechRefusal = Extract<SpeakChunkResult, { ok: false }>;
const no = (reason: ReadAloudRefusal, error = READ_ALOUD_LINES[reason]): SpeechRefusal => ({ ok: false, reason, error });

type SpeechGrant = { ok: true; chunks: string[]; truncated: boolean; conversationId: string } | SpeechRefusal;

/** Whether the caller may hear this message, and the text of it. Everything
 *  the vendor receives is decided here, from the stored row: signed in, the
 *  switch on, an assistant message of a conversation the caller can read, not
 *  end-to-end encrypted, and a team the vendor may receive content from. */
export const authForSpeech = internalMutation({
  args: { message_id: v.id("messages"), chunk: v.number() },
  handler: async (ctx, args): Promise<SpeechGrant> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return no("signed_out");
    const user = await ctx.db.get(userId);
    if (!user?.read_aloud) return no("off");
    const message = await ctx.db.get(args.message_id);
    const conversation = message ? await ctx.db.get(message.conversation_id) : null;
    if (!message || !conversation || message.role !== "assistant") return no("denied");
    if ((await checkConversationAccess(ctx, userId, conversation)) === "denied") return no("denied");
    if (message.is_encrypted || message.encrypted_content) return no("encrypted");
    const { chunks, truncated } = readAloudChunks(message.content);
    if (!chunks.length) return no("empty");
    const refusal = await vendorRefusalFromDb(ctx, { conversationId: conversation._id }, "openai");
    if (refusal) return no("refused", refusal);
    // A chunk that is not there and a deployment with no key reach no vendor: they cost nothing.
    if (!Number.isInteger(args.chunk) || args.chunk < 0 || args.chunk >= chunks.length) return no("empty");
    if (!process.env.OPENAI_API_KEY) return no("unconfigured");
    // Counted last: a refusal above costs the vendor nothing, so it costs the allowance nothing.
    try {
      await checkRateLimit(ctx, userId, "readAloud.chunk", READ_ALOUD_CHUNKS_PER_DAY, 1, READ_ALOUD_WINDOW_MS);
    } catch (e) {
      if (e instanceof RateLimitError) return no("limited");
      throw e;
    }
    return { ok: true, chunks, truncated, conversationId: conversation._id };
  },
});

/** One chunk of a message read aloud: mp3 from OpenAI's speech endpoint on
 *  the deployment's key, behind the same vendor gate as dictation. The
 *  caller fetches chunk 0, 1, ... up to `chunks`. */
export const speakMessage = action({
  args: { message_id: v.id("messages"), chunk: v.number() },
  handler: async (ctx, args): Promise<SpeakChunkResult> => {
    const grant: SpeechGrant = await ctx.runMutation(internal.dictation.authForSpeech, { message_id: args.message_id, chunk: args.chunk });
    if (!grant.ok) return grant;
    const input = Number.isInteger(args.chunk) ? grant.chunks[args.chunk] : undefined;
    if (!input) return no("empty");
    if (!process.env.OPENAI_API_KEY) return no("unconfigured");
    const resp = await openaiFetch({ ctx, scope: { conversationId: grant.conversationId } }, "/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: READ_ALOUD_MODEL, voice: READ_ALOUD_VOICE, input, response_format: "mp3" }),
    });
    if (!resp) return no("refused");
    if (!resp.ok) {
      // The vendor's words stay in the server log; the person gets one line.
      console.error("[read-aloud] speech failed", resp.status);
      return no("failed");
    }
    const audio = await resp.arrayBuffer();
    if (!audio.byteLength || audio.byteLength > READ_ALOUD_MAX_BYTES) return no("failed");
    return { ok: true, chunk: args.chunk, chunks: grant.chunks.length, truncated: grant.truncated, ...spokenEnd(grant.chunks), mime: READ_ALOUD_MIME, audio };
  },
});
