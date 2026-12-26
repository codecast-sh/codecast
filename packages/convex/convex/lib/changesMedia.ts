// What a Changes story may draw on from its sessions: their images, edits to
// instruction text, and the pages and canvases they made. Apart from
// changesAccess.ts, which every write path loads through changesDirty.ts and
// which needs none of these readers (entryClosure.test.ts).
import type { Doc, Id } from "../_generated/dataModel";
import type { TeamVisibleInput } from "./changesAccess";
import { sessionArtifacts, sessionImages, sessionInstructionEdits, type InstructionEdit, type SessionArtifact } from "./sessionMedia";
import type { StorageUrlCtx } from "./storageUrl";

type DbCtx = { db: any };

/** What a story may show from one session: images it posted, its edits to instruction text, and the pages and canvases it made. */
export type ChangesMedia = {
  images: Array<{ url: string; timestamp: number; context: string; origin: ImageOrigin }>;
  edits: InstructionEdit[];
  /** Pages it published and canvases it drew. */
  artifacts?: SessionArtifact[];
};

const MEDIA_IMAGES_PER_SESSION = 6;
const MEDIA_EDITS_PER_SESSION = 3;
const MEDIA_EDIT_CHARS = 900;
const MEDIA_ARTIFACTS_PER_SESSION = 3;
const MEDIA_CONTEXT_CHARS = 220;
/**
 * How far from a story's commits a session's media still belongs to it.
 * Everything a session did since its own previous commit went into this one:
 * the design or report it published first, the screenshots it took while
 * building, however long it worked before committing. A session that commits
 * often keeps a tight window, and one with no earlier commit reaches back
 * MEDIA_LOOKBACK_MS (the window that makes a session an author of the commit).
 * Screenshots checking the result and a page reporting it come up to
 * MEDIA_REACH_MS after.
 */
const MEDIA_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const MEDIA_REACH_MS = 3 * 60 * 60 * 1000;

/** Text the harness injects into a turn (a background task's report, another session's message, a reminder): nobody's words about an image. */
const INJECTED = /<(task-notification|session-message|system-reminder)\b[\s\S]*?<\/\1>/g;

/** A message's words around an image: its text with injected blocks, image markup and links dropped, clipped. */
function imageContext(content: string | undefined): string {
  const text = (content ?? "").replace(INJECTED, " ").replace(/!\[[^\]]*\]\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  return text.length > MEDIA_CONTEXT_CHARS ? `${text.slice(0, MEDIA_CONTEXT_CHARS - 1)}…` : text;
}

/** Who made an image: a person pasted it (often the problem, before the fix), or the work captured it (often the result). */
export type ImageOrigin = "pasted by a person" | "captured during the work";

/** How long after a wordless capture the agent's next words still describe it. */
const CAPTION_REACH_MS = 15 * 60 * 1000;

/**
 * The words that say what an image shows. A capture from a tool (a browser
 * screenshot) arrives in a message with no text of its own; the agent's next
 * words, else its last ones, say what it was looking at.
 */
async function wordsAround(ctx: DbCtx, message: Doc<"messages"> | null, conversationId: Id<"conversations">, at: number): Promise<string> {
  const own = imageContext(message?.content);
  if (own) return own;
  const after: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conversationId).eq("role", "assistant").gte("timestamp", at).lte("timestamp", at + CAPTION_REACH_MS))
    .take(6);
  for (const m of after) if (imageContext(m.content)) return imageContext(m.content);
  const before: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conversationId).eq("role", "assistant").gte("timestamp", at - CAPTION_REACH_MS).lt("timestamp", at))
    .order("desc")
    .take(6);
  for (const m of before) if (imageContext(m.content)) return imageContext(m.content);
  return "";
}

/** The input of the tool call that returned an image (a screenshot command and its URL), clipped. */
async function toolCallInput(ctx: DbCtx, conversationId: Id<"conversations">, toolUseId: string, at: number): Promise<string> {
  const calls: Doc<"messages">[] = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) => q.eq("conversation_id", conversationId).eq("role", "assistant").gte("timestamp", at - CAPTION_REACH_MS).lte("timestamp", at))
    .order("desc")
    .take(8);
  for (const m of calls) {
    const call = m.tool_calls?.find((c) => c.id === toolUseId);
    if (call) return imageContext(call.input).slice(0, 160);
  }
  return "";
}

/** Where a session's work toward a commit at `firstAt` began: its own previous commit, at most MEDIA_LOOKBACK_MS back. */
async function sinceOwnCommit(ctx: DbCtx, conversationId: Id<"conversations">, firstAt: number): Promise<number> {
  const floor = firstAt - MEDIA_LOOKBACK_MS;
  const commits: Doc<"commits">[] = await ctx.db.query("commits").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId)).take(200);
  const before = commits.map((c) => c.timestamp).filter((t) => t < firstAt && t > floor);
  return before.length ? Math.max(...before) : floor;
}

/**
 * The media a story may draw on, per conversation, read only for sessions the
 * team sees in full: the same mode that lets their turns into prose. A
 * session at `summary` contributes nothing here, however much it made.
 */
export async function teamVisibleMedia(
  ctx: DbCtx & StorageUrlCtx,
  inputs: ReadonlyArray<Pick<TeamVisibleInput, "conversation_id" | "mode">>,
  work: { first_at: number; last_at: number },
): Promise<Map<string, ChangesMedia>> {
  const out = new Map<string, ChangesMedia>();
  for (const input of inputs) {
    if (input.mode !== "full") continue;
    const window = { since: await sinceOwnCommit(ctx, input.conversation_id, work.first_at), until: work.last_at + MEDIA_REACH_MS };
    const found = await sessionImages(ctx, input.conversation_id, { ...window, max: MEDIA_IMAGES_PER_SESSION });
    const images = [];
    for (const img of found) {
      const message: Doc<"messages"> | null = await ctx.db.get(img.message_id);
      const toolUse = message?.images?.[img.seq]?.tool_use_id;
      const captured = !!toolUse || (!!message && message.role !== "user") || !!message?.tool_results?.length;
      const words = await wordsAround(ctx, message, input.conversation_id, img.timestamp);
      const call = toolUse ? await toolCallInput(ctx, input.conversation_id, toolUse, img.timestamp) : "";
      images.push({
        url: img.url,
        timestamp: img.timestamp,
        context: [words, call && `(taken with: ${call})`].filter(Boolean).join(" "),
        origin: (captured ? "captured during the work" : "pasted by a person") as ImageOrigin,
      });
    }
    const edits = await sessionInstructionEdits(ctx, input.conversation_id, { ...window, max: MEDIA_EDITS_PER_SESSION, chars: MEDIA_EDIT_CHARS });
    const artifacts = await sessionArtifacts(ctx, input.conversation_id, { ...window, max: MEDIA_ARTIFACTS_PER_SESSION });
    if (images.length || edits.length || artifacts.length) {
      out.set(String(input.conversation_id), { images: images.reverse(), edits, ...(artifacts.length ? { artifacts } : {}) });
    }
  }
  return out;
}
