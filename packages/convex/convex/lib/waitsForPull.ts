// Reviews and comments whose pull request has no row yet: its `opened` job is still to come, or no sync has listed it.
// Each stored delivery waits under the pull request's number, and whatever stores the row lets it go (ct-120903).
import { internal } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { normalizeRepository, prByNumber } from "./gitRefs";
import { githubProcessorOf } from "./githubProcessors";
import { scheduleTakeover } from "./watchedPrSchedule";

/** How many are let go at once: each is a stored delivery, read whole. */
const PAGE = 50;

const waitsUnder = (repository: string, number: number) => `waits:${normalizeRepository(repository)}#${number}:`;

/** Whether this delivery is about a pull request that has no row, and waits for it now. */
export async function waitsForPull(ctx: Pick<MutationCtx, "db">, event: Doc<"github_webhook_events">, payload: any): Promise<boolean> {
  const repository: string | undefined = payload.repository?.full_name ?? payload.pull_request?.base?.repo?.full_name;
  const number: number | undefined = payload.pull_request?.number ?? (payload.issue?.pull_request ? payload.issue.number : undefined);
  // A deletion needs no row, only the note that the comment is gone.
  if (!repository || number === undefined || event.action === "deleted") return false;
  if (await prByNumber(ctx, normalizeRepository(repository), number)) return false;
  const now = Date.now();
  await ctx.db.insert("github_news", { about: `${waitsUnder(repository, number)}${event._id}`, said_at: now, arrived: 0, heard_at: now, event_id: event._id });
  return true;
}

/**
 * The pull request has its row: what waited for it goes back to its queue and gets a job, as when it was stored.
 * Given the new row's id, the machines that watched the pull request without the App move over to it (lib/watchedPrSchedule).
 */
export async function releaseWaiting(ctx: Pick<MutationCtx, "db" | "scheduler">, repository: string, number: number, inserted?: Id<"pull_requests">): Promise<void> {
  if (inserted) await scheduleTakeover(ctx, { _id: inserted, repository: normalizeRepository(repository), number });
  const under = waitsUnder(repository, number);
  // ";" is the character after ":", so this is every one of the pull request.
  const waiting = await ctx.db.query("github_news").withIndex("by_about", (q) => q.gte("about", under).lt("about", `${under.slice(0, -1)};`)).take(PAGE);
  for (const row of waiting) {
    await ctx.db.delete(row._id);
    const event = row.event_id && (await ctx.db.get(row.event_id));
    if (!event) continue;
    await ctx.db.patch(event._id, { processed: false });
    // One of the page has no processor of its own: its sweep takes it.
    const own = githubProcessorOf(event.event_type, event.action);
    if (own) await ctx.scheduler.runAfter(0, own.fn, { event_id: event._id });
  }
  if (waiting.length === PAGE) await ctx.scheduler.runAfter(0, internal.lateWebhooks.release, { repository, number });
}
