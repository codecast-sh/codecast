// When a session's title is (re)generated, and the first prompt it reads. A
// leaf, so messages.ts (every synced message) does not load the title
// pipeline in titleGeneration.ts.
import type { MutationCtx } from "../functions";
import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isToolResultCarrier, parseWorkflowHarnessFrame } from "@codecast/shared/contracts";
import { skipsOptionalWork } from "./optionalWork";
import { isLowSignalPrompt } from "./titleText";

// Floor between generateTitle schedulings for one conversation. The
// no-subtitle fallback fires on every sync batch of an untitled conversation;
// without a floor, one busy untitled session enqueues a job per batch (~1/s),
// and once the scheduler lags, subtitles stop being written, which makes every
// active conversation untitled — jobs then arrive faster than they run and the
// queue never recovers (the 2026-07 scheduler wedge). The stamp starts unset,
// so a new session still gets its first title at message 2.
export const TITLE_GEN_MIN_INTERVAL_MS = 5 * 60 * 1000;

// Single gate for scheduling title generation from message writes. Covers the
// count milestones for every count in (prevMessageCount, newMessageCount] plus
// the no-subtitle self-heal, then rate-limits by title_gen_scheduled_at.
export async function maybeScheduleTitleGeneration(
  ctx: MutationCtx,
  conversation: Doc<"conversations">,
  prevMessageCount: number,
  newMessageCount: number,
): Promise<void> {
  if (conversation.skip_title_generation) return;
  let shouldGen = false;
  for (let c = prevMessageCount + 1; c <= newMessageCount; c++) {
    if (shouldGenerateTitle(c)) { shouldGen = true; break; }
  }
  if (!shouldGen && conversation.subtitle === undefined && newMessageCount > 2) {
    shouldGen = true;
  }
  if (!shouldGen) return;
  const now = Date.now();
  if (now - (conversation.title_gen_scheduled_at ?? 0) < TITLE_GEN_MIN_INTERVAL_MS) return;
  // A session that has its title waits for the next milestone; the stamp stays unset so that one is not held back.
  const titled = conversation.title_is_custom || conversation.subtitle !== undefined;
  if (titled && (await skipsOptionalWork(ctx))) return;
  await ctx.db.patch(conversation._id, { title_gen_scheduled_at: now });
  await ctx.scheduler.runAfter(0, internal.titleGeneration.generateTitle, {
    conversation_id: conversation._id,
  });
}

// The opening of the first prompt a session was given, for search
// (conversations.first_prompt): what the session was when it began, which its
// title stops saying once the work moves on. A workflow subagent's first
// prompt is its computed task, without the harness's frame line. `rows` are
// oldest first. Stamped once by the message writers, while the session is
// young enough that the batch at hand holds its opening.
export const FIRST_PROMPT_CHARS = 400;

export const FIRST_PROMPT_STAMP_WINDOW = 50;

export function firstPromptOf(
  rows: ReadonlyArray<{ role: string; content?: string | null; tool_results?: readonly unknown[] | null }>,
): string | undefined {
  for (const m of rows) {
    if (m.role !== "user" || !m.content || isToolResultCarrier(m) || isLowSignalPrompt(m.content)) continue;
    const text = (parseWorkflowHarnessFrame(m.content.trimStart())?.body ?? m.content).replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, FIRST_PROMPT_CHARS);
  }
  return undefined;
}

export function shouldGenerateTitle(messageCount: number): boolean {
  if (messageCount === 2) return true;
  if (messageCount <= 20) return messageCount % 5 === 0;
  if (messageCount <= 60) return messageCount % 10 === 0;
  return messageCount % 20 === 0;
}
