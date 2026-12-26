// Kaneo as an issue provider (docs/architecture/issue-sync.md S12, S13).
//
// Kaneo is open-source and self-hosted: a connection is an API key pasted for
// the person's own server, so unlike Linear and GitHub it carries a custom base
// URL and optional headers (an access gateway's service token, say), and every
// call goes through the client in kaneoApi.ts, which sends it through the
// outbound guard with the key scrubbed from anything it throws.
//
// What Kaneo gives and does not, honestly:
//  - Tasks, columns, projects, comments and members have REST endpoints, all
//    used here. A project is the container, and its columns are the statuses.
//  - A task has no update time and no labels we sync. A pull therefore lists
//    the whole board each time, and reads comments for a bounded number of
//    tasks, since a key is limited to 100 requests a minute.
//  - Per project, Kaneo can POST task events to a URL, signed with an
//    HMAC-SHA256 hex of the raw body in `X-Kaneo-Signature`. Those events are
//    treated as a nudge: the task is read again from Kaneo, so a replayed or
//    forged delivery can only cause a read of a task we already sync.

import { internal } from "../../_generated/api";
import type { TokenCredential } from "../../tokenConnectors";
import { verifyHmacHex } from "../hmac";
import { scrubbingErrors } from "../issueEndpoint";
import { pushingFields } from "../pushLease";
import { OutboundUrlError } from "../outboundUrlGuard";
import { MAX_PUSH_RETRIES, retryDelay } from "../pushRetry";
import { diffAgainstTask, type NormalizedComment, type NormalizedIssue } from "../issueMapping";
import * as api from "./kaneoApi";
import { reloaded, remembered, rememberedUnless } from "./kaneoCache";
import { sweepMissing } from "./kaneoSweep";
import { KANEO_FIELDS } from "@codecast/shared/contracts/trackerFields";
import {
  kaneoColumnFor,
  kaneoPriorityFor,
  normalizeKaneoComment,
  normalizeKaneoTask,
  seenHash,
  type ColumnInfo,
  type KaneoContext,
} from "./kaneoMapping";
import type { IssueProviderAdapter, ProviderConn } from "./types";

/** Comment reads one pull may make: a key gets 100 requests a minute, and a pull also lists pages and members. */
const COMMENT_READS_PER_PULL = 40;
const PAGE_TASKS = 100;

/** Tasks a window holds on average. Half the pull's budget, so a window that runs well over its share still fits it. */
const WINDOW_TASKS = 20;
const HASH_SPACE = 2 ** 32;

/**
 * Whether the pull numbered `round` reads a task's comments. A pull can afford
 * 40 comment reads, so a board of more tasks is read in turns. A task's id puts
 * it at a point of a ring, the ring is cut into `ceil(tasks / 20)` windows, and
 * the round picks the window: a window holds 20 tasks on average, so reaching
 * 40 is far off its norm. The round is the source's own count of completed
 * pulls (`comment_round`), so it steps by exactly one however the pulls are
 * spaced, and every task is reached within two turns of the windows while the
 * board's size holds (a board that grows or shrinks re-cuts the ring). After
 * each turn the cuts move, so a window that did overflow meets different
 * neighbours and its tail is not left out for good. A pull that stops at a 429
 * leaves the rest of its window for the next turn. A board of 40 or fewer reads
 * every task each time. The webhooks bring a comment the moment it is made.
 */
export function commentSlot(taskId: string, boardSize: number, round: number): boolean {
  if (boardSize <= COMMENT_READS_PER_PULL) return true;
  const windows = Math.ceil(boardSize / WINDOW_TASKS);
  const turn = Math.floor(round / windows);
  const shift = Math.imul(turn + 1, 0x9e3779b1) >>> 0;
  const at = ((parseInt(seenHash(taskId), 16) % HASH_SPACE) + HASH_SPACE - shift) % HASH_SPACE;
  return Math.floor((at * windows) / HASH_SPACE) === round % windows;
}

/** Kaneo user id to email for a workspace; empty when the members cannot be read (assignees then stay unmatched). */
async function memberEmails(conn: ProviderConn, workspaceId: string | undefined, how: "held" | "fresh" | ((members: any[]) => boolean) = "held"): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!workspaceId) return out;
  try {
    const scope = `members:${workspaceId}`;
    const load = () => api.listMembers(conn, workspaceId);
    // A function says what a read needs to find: the held list is read again once a minute at most when it lacks it.
    const members = how === "fresh" ? await reloaded(conn, scope, load) : typeof how === "function" ? await rememberedUnless(conn, scope, load, how) : await remembered(conn, scope, load);
    for (const m of members) if (m?.id && m.email) out.set(m.id, String(m.email).toLowerCase());
  } catch (error) {
    // A key that may not list members still syncs everything else.
    if (!(error instanceof api.KaneoApiError)) throw error;
  }
  return out;
}

/** The Kaneo user for one of our people: the member whose email is one of theirs. */
async function memberFor(conn: ProviderConn, workspaceId: string | undefined, emails: string[]): Promise<string | undefined> {
  if (!workspaceId || emails.length === 0) return undefined;
  const wanted = new Set(emails.map((e) => e.toLowerCase()));
  // A member added in the last minute is not in what was held: ask again before saying there is none,
  // though only once a minute, as a person with no Kaneo account misses every time.
  const absent = (members: any[]) => !members.some((m) => m?.email && wanted.has(String(m.email).toLowerCase()));
  for (const [id, email] of await memberEmails(conn, workspaceId, absent)) if (wanted.has(email)) return id;
  return undefined;
}

/**
 * One task, and optionally its comments, read fresh from Kaneo: what a webhook
 * delivery is answered with. `GET /task/{id}` is the source of truth for the
 * task, so the delivery's own fields are never trusted.
 */
export async function readKaneoTask(
  conn: ProviderConn,
  taskId: string,
  projectId: string,
  opts: { comments?: boolean; now?: number; raw?: any } = {},
): Promise<{ issue: NormalizedIssue; comments: NormalizedComment[] }> {
  const now = opts.now ?? Date.now();
  // A delivery has already read the task to learn where it is (`raw`).
  const [task, project] = await Promise.all([opts.raw ?? api.getTask(conn, taskId), remembered(conn, `project:${projectId}`, () => api.getProject(conn, projectId))]);
  // What is held is up to a minute old. A status or an assignee it does not know is a column or a member
  // made since, and mapping it by guess would record the guess as what Kaneo holds (`seen`), so ask again
  // first (once a minute at most per scope: a member with no email, or a key that may not list them, misses every time).
  const slug = task?.status;
  const unknownSlug = typeof slug === "string" && slug !== "" && slug !== "planned" && slug !== "archived";
  const columns = await rememberedUnless(conn, `columns:${projectId}`, () => api.listColumns(conn, projectId), (held) => unknownSlug && !held.some((c) => c.slug === slug));
  const who = task?.userId ?? task?.assigneeId;
  const emails = await memberEmails(conn, project.workspaceId, who ? (members) => !members.some((m) => m?.id === who) : "held");
  const ctx: KaneoContext = { projectId, projectSlug: project.slug, workspaceId: project.workspaceId, columns, memberEmails: emails, now };
  const issue = normalizeKaneoTask(task, ctx);
  const comments = opts.comments === false ? [] : (await api.listComments(conn, taskId)).map((c) => normalizeKaneoComment(c, issue.id, { now }));
  return { issue, comments };
}

export const kaneoAdapter: IssueProviderAdapter = {
  id: "kaneo",
  customEndpoint: true,
  fields: KANEO_FIELDS,
  fieldClock: "read",

  async connect(ctx, scope) {
    const found = await ctx.runQuery(internal.tokenConnectors.tokenConnectionFor, {
      provider: "kaneo",
      team_id: scope.teamId,
      user_id: scope.userId,
    });
    if (!found) return null;
    const cred: TokenCredential = await ctx.runAction(internal.tokenConnectors.getTokenCredential, { connection_id: String(found.connection_id) });
    // The message names the reconnect and never a secret (readTokenCredential).
    if (!cred.ok) throw new Error(cred.error);
    return { token: cred.token, endpoint: cred.endpoint };
  },

  // A bare task has neither its project's slug nor its columns, so the
  // identifier is its id and the status reads from the slug alone. Pull and
  // the webhook read those too and call the mapping directly.
  normalizeIssue: (raw, opts) => normalizeKaneoTask(raw, { projectId: String(raw?.projectId ?? ""), now: opts?.now, deleted: opts?.deleted, actor: opts?.actor }),
  normalizeComment: (raw, opts) => normalizeKaneoComment(raw, opts?.issue_id ?? String(raw?.taskId ?? ""), opts),
  diff(task, issue, resolved) {
    // Labels are not synced from Kaneo (kaneoMapping), so its empty list must
    // never read as "clear them".
    const { labels: _labels, ...diff } = diffAgainstTask(task, issue, resolved);
    // A field a push is writing or has waiting shows a value in flight: the
    // read after the lease ends judges it (lib/pushLease).
    for (const field of pushingFields(task.external)) delete (diff as Record<string, unknown>)[field];
    // Kaneo stamps no update time, so every read is "newer" than any local
    // edit and the engine's freshness gate cannot protect one. What can: a
    // field applies only when Kaneo's value moved off the one we last saw
    // there. A local edit still on its way (or one whose push failed) meets a
    // Kaneo that has not changed, and the echo of our own push meets the value
    // the push recorded; neither writes. A task with no record yet applies
    // whatever differs, as before.
    const seen = task.external?.seen;
    if (!seen || !issue.seen) return diff;
    const out: Record<string, unknown> = { ...diff };
    // A task that was gone and is on the board again was dropped here, and `seen` still holds the status it
    // had: its status comes back from Kaneo. Anything else a person changed meanwhile stays (afterUpdate pushes it).
    const reopened = !!task.external?.gone && task.status === "dropped";
    for (const field of Object.keys(out)) {
      if (field === "status" && reopened) continue;
      if (issue.seen[field] !== undefined && issue.seen[field] === seen[field]) delete out[field];
    }
    return out as typeof diff;
  },

  // A task that came back to the board keeps what a person changed here while it was gone, and those
  // changes were refused a push at the time. They go to Kaneo now: the fields the read left alone and
  // that still differ from what Kaneo holds.
  async afterUpdate(ctx, task, issue, applied, resolved) {
    if (!task.external?.gone || issue.deleted) return;
    const { labels: _labels, ...wanted } = diffAgainstTask(task, issue, resolved);
    const fields = Object.keys(wanted).filter((field) => !(field in applied));
    if (fields.length > 0) await ctx.scheduler.runAfter(0, internal.issueSync.pushTask, { task_id: task._id, fields });
  },

  async pushTask(_ctx, conn, info, want) {
    const ext = info.external;
    // Deleted in Kaneo or moved out of the project: a write would land in another project.
    if (ext.gone) return { skipped: "gone" };
    const projectId = ext.project_id;
    if (!projectId) return { skipped: "no_project" };
    const patch: api.KaneoTaskPatch = {};
    const seen: Record<string, string> = {};
    if (want.has("title")) {
      patch.title = info.title;
      seen.title = seenHash(info.title);
    }
    if (want.has("description")) {
      patch.description = info.description;
      seen.description = seenHash(info.description);
    }
    if (want.has("priority") && info.priority) {
      patch.priority = kaneoPriorityFor(info.priority);
      seen.priority = patch.priority;
    }
    if (want.has("status")) {
      // Read fresh: a column deleted in the last minute is not one to write.
      const column = kaneoColumnFor(info.status, await reloaded(conn, `columns:${projectId}`, () => api.listColumns(conn, projectId)), info.status_name);
      // A project with no column for this category has nowhere to put the task.
      if (column) {
        patch.status = column.slug;
        seen.status = column.slug;
      }
    }
    if (want.has("assignee")) {
      if (info.assignee_cleared) {
        patch.userId = null;
        seen.assignee = "";
      } else {
        const userId = await memberFor(conn, ext.team_id, info.assignee_emails);
        if (userId) {
          patch.userId = userId;
          seen.assignee = userId;
        }
      }
    }
    if (Object.keys(patch).length === 0) return { skipped: "nothing_to_push" };
    await api.patchTask(conn, ext.id, patch);
    // What was written, so its echo reads as nothing new (see `diff`).
    return { pushed: true, seen };
  },

  // A rate limit, a server error, a timeout or a dropped connection says "not now": the same fields are
  // pushed again after a wait. Any other answer (a 400, a 401, a 404) would come back the same, so it stays.
  pushRetry(error, retries) {
    if (retries >= MAX_PUSH_RETRIES) return null;
    // The guard turns a timeout or a dropped connection into "could not reach <host>", and a refused address or a
    // redirect into other words, so the first alone is a failure of the moment.
    const unreachable = error instanceof OutboundUrlError && /^could not reach /.test(error.message);
    const rejected = error instanceof api.KaneoApiError && (error.status === 429 || (error.status >= 500 && error.status <= 599));
    return rejected || unreachable ? retryDelay(error instanceof api.KaneoApiError ? error.retryAfterMs : undefined, retries + 1) : null;
  },

  async createIssue(_ctx, conn, source, info) {
    const projectId = source.external_id;
    const workspaceId = source.external_key;
    const columns: ColumnInfo[] = await api.listColumns(conn, projectId);
    const column = kaneoColumnFor(info.status, columns) ?? columns[0];
    if (!column) return { skipped: "no_columns" };
    const userId = await memberFor(conn, workspaceId, info.assignee_emails);
    // The project is read first: a task created in Kaneo and then not linked here
    // would be imported a second time by the next reconcile.
    const project = await api.getProject(conn, projectId);
    const created = await api.createTask(conn, projectId, {
      title: info.title,
      description: info.description,
      priority: kaneoPriorityFor(info.priority),
      status: column.slug,
      ...(userId ? { userId } : {}),
    });
    return { issue: normalizeKaneoTask(created, { projectId, projectSlug: project.slug, workspaceId: project.workspaceId, columns }) };
  },

  async pushComment(conn, ext, text) {
    if (!ext.id || ext.gone) return null;
    const created = await api.createComment(conn, ext.id, text);
    return created?.id ? { id: String(created.id) } : null;
  },

  async verifyWebhook(req) {
    // A missing secret is our deployment's misconfiguration: 500 asks Kaneo to
    // retry once it is set, where a 401 would say give up.
    if (!req.secret) return { ok: false, status: 500, error: "Webhook not configured" };
    // HMAC-SHA256 of the exact raw body, lowercase hex, in `X-Kaneo-Signature`.
    if (!(await verifyHmacHex(req.rawBody, req.header("x-kaneo-signature"), req.secret))) {
      return { ok: false, status: 401, error: "Invalid signature" };
    }
    let payload: any;
    try {
      payload = JSON.parse(req.rawBody);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON" };
    }
    // No replay window: Kaneo signs no timestamp for us to hold it to, and a
    // delivery only makes us read the task again (kaneoWebhooks.ts).
    return { ok: true, payload };
  },

  async pull(conn, source, { resume, maxPages, withoutComments }, apply) {
    const projectId = source.external_id;
    const now = Date.now();
    const round = source.comment_round ?? 0;
    const firstPage = Math.max(1, resume.page ?? 1);
    let emails: Map<string, string> | undefined;
    let commentReads = withoutComments ? 0 : COMMENT_READS_PER_PULL;
    let boardSize = 0;
    let next: number | undefined;
    // Every id the board listed, kept while the one run can list all of it.
    const seen: string[] = [];
    let limited = false;

    for (let page = firstPage; page < firstPage + maxPages; page++) {
      const board = await api.listBoardPage(conn, projectId, page);
      const { data } = board;
      emails ??= await memberEmails(conn, data.workspaceId, "fresh");
      const columns: ColumnInfo[] = data.columns.map((c) => ({ slug: c.slug, name: c.name, isFinal: !!c.isFinal }));
      const ctx: KaneoContext = { projectId, projectSlug: data.slug, workspaceId: data.workspaceId, columns, memberEmails: emails, now };
      const tasks = [...data.columns.flatMap((c) => c.tasks ?? []), ...(data.plannedTasks ?? []), ...(data.archivedTasks ?? [])];
      // The board's size: the count Kaneo gives, else as far as one look tells (this page, or a full page
      // per page, which over-counts by under a page and holds steady while the page count does).
      const total = board.pagination?.total;
      boardSize ||= typeof total === "number" && total >= 0 ? total : (board.pagination?.totalPages ?? 1) > 1 ? board.pagination.totalPages * PAGE_TASKS : tasks.length;

      for (const raw of tasks) {
        const issue = normalizeKaneoTask(raw, ctx);
        seen.push(issue.id);
        let comments: NormalizedComment[] = [];
        if (commentReads > 0 && commentSlot(issue.id, boardSize, round)) {
          commentReads--;
          try {
            comments = (await api.listComments(conn, issue.id)).map((c) => normalizeKaneoComment(c, issue.id, { now }));
          } catch (error) {
            // Past the rate limit the pull still applies the tasks; the next
            // run and the webhooks bring the comments.
            if (!(error instanceof api.KaneoApiError) || error.status !== 429) throw error;
            commentReads = 0;
            limited = true;
          }
        }
        await apply(issue, comments);
      }
      next = page < (board.pagination?.totalPages ?? page) ? page + 1 : undefined;
      if (!next) break;
    }
    // Complete only when this run read every page and the key was not near its limit.
    return next ? { next: { page: next } } : firstPage === 1 && !limited ? { seen } : {};
  },

  async afterPull(ctx, conn, source, seen) {
    if (seen) await scrubbingErrors(conn.endpoint, [conn.token], () => sweepMissing(ctx, conn, source, seen));
  },

  async listCandidates(ctx, scope) {
    const conn = await kaneoAdapter.connect(ctx, scope);
    if (!conn) return [];
    return await scrubbingErrors(conn.endpoint, [conn.token], async () => {
      const out: Array<{ kind: string; external_id: string; external_key?: string; name: string }> = [];
      for (const workspace of await api.listWorkspaces(conn)) {
        for (const project of await api.listProjects(conn, workspace.id)) {
          if (project.archivedAt) continue;
          // The workspace id rides along: a push needs it to find the members.
          out.push({ kind: "kaneo_project", external_id: project.id, external_key: workspace.id, name: api.safeLabel(conn, `${workspace.name} / ${project.name}`) });
        }
      }
      return out;
    });
  },

  async healthRows(ctx, source) {
    if (!source.team_id) return [];
    return [await ctx.db
      .query("app_installations")
      .withIndex("by_provider_team", (q: any) => q.eq("provider", "kaneo").eq("team_id", source.team_id))
      .first()];
  },
};
