import { parseWorkflowHarnessFrame, stripPastedContent } from "@codecast/shared/contracts";
import { promptTitle } from "@codecast/shared/contracts/assistant";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { clipText } from "./wellFormed";

const TAG_MARKER = /<\/?[a-zA-Z][\w-]*(?:\s[^>]*)?>/g;
const LINE_MARKER = /^[ \t]*(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm;

/** What a session is called from the moment its row exists until the title
 *  pass names it: the first of `texts` that has words (its brief, a bound
 *  task's title, the session it continues), cut by the shared promptTitle
 *  rule. Stored as a plain title, never custom and with no subtitle, which is
 *  how the title pass knows to replace it (titleGeneration.setTitleAndSubtitle)
 *  and how a name a person or `--title` gave still wins over it. Empty texts
 *  give nothing, so the row stays untitled rather than wrongly named. */
export function provisionalTitle(...texts: Array<string | null | undefined>): { title: string } | Record<string, never> {
  for (const text of texts) {
    if (!text?.trim()) continue;
    // A flow station's brief opens with harness boilerplate; name it by its
    // task. A wrapped message (`<session-message …>`) is named by its words.
    // A brief that opens with a heading or a list item is named by its words.
    const body = stripPastedContent(parseWorkflowHarnessFrame(text)?.body ?? text).replace(TAG_MARKER, " ").replace(LINE_MARKER, "");
    const title = promptTitle(body);
    if (title) return { title };
  }
  return {};
}

/** A session still waiting to start (in the work queue, or for a subagent
 *  slot) has no transcript, so the title pass that names a running session at
 *  its second message never reaches it, and it would sit under its first
 *  words for as long as it waits. Name it now from the words it will start
 *  with (titleGeneration.getConversationForTitle reads them while it has no
 *  messages). Once per row: a pass already scheduled holds the floor. */
export async function titleWaitingSession(ctx: { db: any; scheduler?: { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> } }, conversation: any): Promise<void> {
  if (!ctx.scheduler || !conversation || (conversation.message_count ?? 0) > 0) return;
  if (conversation.start_queue_key === undefined && conversation.subagent_slot !== "queued") return;
  if (conversation.skip_title_generation || conversation.title_is_custom || conversation.subtitle !== undefined || conversation.title_gen_scheduled_at) return;
  await ctx.db.patch(conversation._id, { title_gen_scheduled_at: Date.now() });
  await ctx.scheduler.runAfter(0, internal.titleGeneration.generateTitle, { conversation_id: conversation._id });
}

/** Names a session nobody has named yet by the first words sent into it,
 *  while nothing has synced from its agent. Takes the conversation row the
 *  caller already read in this transaction. */
export async function nameUntitledSession(ctx: { db: any }, conversation: any, text: string | undefined): Promise<void> {
  if (!conversation || conversation.title || (conversation.message_count ?? 0) > 0) return;
  const named = provisionalTitle(text);
  if ("title" in named) await ctx.db.patch(conversation._id, named);
}

// First-message fetch only feeds a title fallback, so it's only needed for
// the title-less conversations that actually made the displayed slice.
export async function resolveFirstMessageTitles(ctx: QueryCtx, convs: Doc<"conversations">[]) {
  const firstMsgByConv = new Map<string, string>();
  await Promise.all(
    convs.map(async (conv) => {
      if (conv.title) return;
      const firstMessages = await ctx.db
        .query("messages")
        .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv._id))
        .order("asc")
        .take(10);
      for (const msg of firstMessages) {
        const hasToolResults = msg.tool_results && msg.tool_results.length > 0;
        if (msg.role === "user" && !hasToolResults) {
          const text = msg.content?.trim();
          if (text) {
            let firstUserMessage = clipText(text, 120);
            if (text.length > 120) firstUserMessage += "...";
            firstMsgByConv.set(conv._id.toString(), firstUserMessage);
            break;
          }
        }
      }
    })
  );
  return firstMsgByConv;
}
