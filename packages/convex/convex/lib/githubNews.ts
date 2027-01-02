// The newest thing GitHub told about one pull request, commit status, deployment or review thread. Its deliveries can be
// worked off out of order: a job starts late, or fails and lateWebhooks.sweep takes its delivery hours later. Each says
// how the thing stood when it was sent, so an older one must not be written over a newer one (ct-120903).
// The newest news shuts out every older delivery for good, so note it only where all it says is written: a pull request
// delivery through githubWebhooks.hearPull, a status on the checks, and on the deploy only where one is recorded.
// Reviews and comments hold GitHub's time on their own rows; a push adds commits and rewinds nothing.
import type { MutationCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { normalizeRepository } from "@codecast/shared/contracts";
import type { CheckEntry } from "./gitRefs";

/** Longer than a delivery can wait (lateWebhooks) or be sent again (3 days). */
const KEPT_MS = 7 * 24 * 3600_000;

type News = { about: string; said_at?: number; state?: string; check?: CheckEntry };
type Stored = Pick<Doc<"github_webhook_events">, "event_type" | "created_at" | "_creationTime">;

const timeOf = (...times: unknown[]): number | undefined =>
  times.map((t) => (typeof t === "string" ? Date.parse(t) : NaN)).find(Number.isFinite);

export const pullNews = (github_pr_id: number) => `pull:${github_pr_id}`;
/** Head, base, draft and reviewers as read from GitHub (applyMergeState): that read brings no title or state, so it is no news of those. */
export const headNews = (github_pr_id: number) => `head:${github_pr_id}`;
export const statusNews = (repository: string, sha: string, context: string) => `status:${normalizeRepository(repository)}:${sha.toLowerCase()}:${context}`;
const runNews = (repository: string, sha: string, id: string) => `check:${normalizeRepository(repository)}:${sha.toLowerCase()}:${id}`;

/**
 * Keep a check run or suite by its commit, whatever pull requests show it: one's `opened` or push can still be to come,
 * and a commit pushed over can be made the head again. A run that finished is not put back by its own `created`.
 */
export async function keepCheck(ctx: Pick<MutationCtx, "db">, repository: string, sha: string, entry: CheckEntry): Promise<void> {
  const about = runNews(repository, sha, entry.external_id ?? entry.name);
  if ((await heardOf(ctx, about))?.check?.status === "completed" && entry.status !== "completed") return;
  await noteNews(ctx, { about, said_at: Date.now(), check: { ...entry, sha } });
}

/** All that was heard of a commit's checks: its last statuses, runs and suites. Every one, or a failure left out would read as a pass. */
export async function checksHeardOf(ctx: Pick<MutationCtx, "db">, repository: string, sha: string): Promise<CheckEntry[]> {
  // ";" is the character after ":", so this is every one of the commit.
  const under = (about: string) => ctx.db.query("github_news").withIndex("by_about", (q) => q.gte("about", about).lt("about", `${about.slice(0, -1)};`)).collect();
  const rows = [...(await under(statusNews(repository, sha, ""))), ...(await under(runNews(repository, sha, "")))];
  return rows.flatMap((r) => (r.check ? [r.check] : []));
}
/** What a status or a deployment said of a commit's deploy (deployTargetsCi.recordGithubDeployStatus). */
export const deployNews = (repository: string, sha: string, context: string) => `deploy:${normalizeRepository(repository)}:${sha.toLowerCase()}:${context}`;

/** The kinds whose order is kept here. */
const ORDERED = new Set(["pull_request", "status", "deployment_status", "pull_request_review_thread"]);
export const keepsOrder = (eventType: string): boolean => ORDERED.has(eventType);

/** What a delivery is about and when GitHub said it; null for a kind whose order is not kept here. */
export function newsOf(eventType: string, p: any): News | null {
  const repository: string | undefined = p?.repository?.full_name;
  const pull = p?.pull_request;
  switch (eventType) {
    case "pull_request":
      return pull?.id == null ? null : { about: pullNews(pull.id), said_at: timeOf(pull.updated_at), state: pull.state };
    case "status":
      return repository && p.sha && p.context ? { about: statusNews(repository, p.sha, p.context), said_at: timeOf(p.updated_at, p.created_at) } : null;
    case "deployment_status": {
      const { deployment: d, deployment_status: s } = p ?? {};
      return repository && d?.sha && d.environment && s
        ? { about: deployNews(repository, d.sha, d.environment), said_at: timeOf(s.updated_at, s.created_at) } : null;
    }
    case "pull_request_review_thread": {
      const thread = p?.thread?.node_id ?? p?.thread?.comments?.[0]?.id;
      return thread == null ? null : { about: `thread:${thread}`, said_at: timeOf(p.updated_at, pull?.updated_at), state: p.action };
    }
    default:
      return null;
  }
}

type Heard = Doc<"github_news"> | null;
const heardOf = (ctx: Pick<MutationCtx, "db">, about: string): Promise<Heard> =>
  ctx.db.query("github_news").withIndex("by_about", (q) => q.eq("about", about)).first();
// GitHub's times are whole seconds: within one, the order of arrival decides.
const isOld = (heard: Heard, said_at: number, arrived: number): boolean =>
  !!heard && (heard.said_at > said_at || (heard.said_at === said_at && heard.arrived > arrived));

/** Whether newer news of `about` was heard than what GitHub said at `said_at`. Writes nothing. */
export const knownSince = async (ctx: Pick<MutationCtx, "db">, about: string, said_at: number, arrived: number): Promise<boolean> =>
  isOld(await heardOf(ctx, about), said_at, arrived);

/** Whether the pull request's head, base, draft and reviewers were read from GitHub after this delivery was sent. */
export async function headReadSince(ctx: Pick<MutationCtx, "db">, event: Stored, payload: any): Promise<boolean> {
  const pull = payload?.pull_request;
  return pull?.id != null && (await knownSince(ctx, headNews(pull.id), timeOf(pull.updated_at) ?? event.created_at, event._creationTime ?? event.created_at));
}

/** Write down what GitHub said at `said_at`. `old`: newer news was heard already, and `state` is what that one said. */
export async function noteNews(ctx: Pick<MutationCtx, "db">, { about, said_at, state, check }: News & { said_at: number }, arrived = 0): Promise<{ old: boolean; state?: string }> {
  const heard = await heardOf(ctx, about);
  if (heard && isOld(heard, said_at, arrived)) return { old: true, state: heard.state };
  const row = { about, said_at, arrived, heard_at: Date.now(), state, ...(check ? { check } : {}) };
  if (heard) await ctx.db.patch(heard._id, row);
  else await ctx.db.insert("github_news", row);
  return { old: false, state };
}

/** Hear a stored delivery, in the transaction that applies it. `check`: what a commit status is on a pull request. */
export async function hearNews(ctx: Pick<MutationCtx, "db">, event: Stored, payload: any, check?: CheckEntry): Promise<{ old: boolean; state?: string }> {
  const news = newsOf(event.event_type, payload);
  if (!news) return { old: false };
  return await noteNews(ctx, { ...news, check, said_at: news.said_at ?? event.created_at }, event._creationTime ?? event.created_at);
}

const threadOfComment = (id: number) => `comment-thread:${id}`;

/** A thread was resolved or not while one of its comments is not stored yet: the comment finds it here (threadHeardOf). */
export async function noteThreadOf(ctx: Pick<MutationCtx, "db">, commentId: number, payload: any): Promise<void> {
  const thread = newsOf("pull_request_review_thread", payload);
  if (thread) await noteNews(ctx, { about: threadOfComment(commentId), said_at: Date.now(), state: thread.about });
}

/** How the thread of a comment now stored stands, when it was heard before the comment. */
export async function threadHeardOf(ctx: Pick<MutationCtx, "db">, commentId: number): Promise<{ resolved: boolean; resolved_at?: number; github_thread_id?: string } | null> {
  const about = (await heardOf(ctx, threadOfComment(commentId)))?.state;
  const thread = about ? await heardOf(ctx, about) : null;
  if (!about || !thread) return null;
  const id = about.slice("thread:".length);
  const resolved = thread.state === "resolved";
  // A thread that came without its id goes by its first comment's number.
  return { resolved, ...(resolved ? { resolved_at: thread.heard_at } : {}), ...(/^\d+$/.test(id) ? {} : { github_thread_id: id }) };
}

/** Forget what no delivery can be older than any more, `max` at a time, from `after` on. Where the next page starts, or null at the end. */
export async function pruneNews(ctx: Pick<MutationCtx, "db">, max: number, after = 0): Promise<number | null> {
  const old = await ctx.db.query("github_news").withIndex("by_heard_at", (q) => q.gte("heard_at", after).lt("heard_at", Date.now() - KEPT_MS)).take(max);
  for (const row of old) await ctx.db.delete(row._id);
  return old.length === max ? old[old.length - 1].heard_at : null;
}
