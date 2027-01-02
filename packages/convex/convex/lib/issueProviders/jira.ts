// Jira Cloud as an issue provider (docs/architecture/issue-sync.md S12, S15).
//
// A connection is a site address, an account email and an API token, pasted for
// the person's own site, so like Kaneo it carries a base URL (and optional
// headers) and every call goes through jiraApi.ts, which runs the outbound
// guard on each request and scrubs the secrets out of anything it throws.
//
// What Jira gives, and what this does with it:
//  - Issues have an update time, so the engine's timestamp guard judges a read
//    against our last push of a field, as on Linear and GitHub. What a push writes
//    comes back in Jira's own spelling (a one-line summary, labels with no
//    spaces, Markdown rewritten), so `diff` drops a field whose Jira value is
//    just our value in that spelling: our own write is not an edit.
//  - Status moves only along the workflow's transitions: read what is offered
//    from where the issue is, take the one that leads to our category, and when
//    none does, leave the issue alone and say why on the task.
//  - Descriptions and comments are ADF (adfToMarkdown, markdownToAdf).
//  - Admin webhooks are signed with a secret the admin sets (`X-Hub-Signature:
//    sha256=<hex>` of the raw body). An unsigned delivery is refused. A delivery
//    is a nudge: the issue is read again (jiraWebhook.ts).
//  - The reconcile searches `project = <id>` by `updated` and pages by token.
//    JQL dates are in the searching user's time zone, so the window is written as
//    minutes back from now (`updated >= "-90m"`), which no time zone moves.
//
//  - Ids are a site's own: every project, issue and comment id we store carries the site
//    (`acme.atlassian.net:10001`, jiraMapping.ts), and `bare` takes it off before a call.
//  - A credential Jira no longer knows can read as an empty answer, so every pull begins by asking who it is.
//
// Jira Data Center speaks REST v2 with a personal access token and wiki markup.
// Its webhooks carry no signature in the public documentation, which refuses
// them here, so only Cloud is built; the transport and the mapping are the seam.

import { internal } from "../../_generated/api";
import type { TokenCredential } from "../../tokenConnectors";
import { verifyHmacHex } from "../hmac";
import { scrubEndpoint, scrubbingErrors } from "../issueEndpoint";
import { OutboundUrlError } from "../outboundUrlGuard";
import { MAX_PUSH_RETRIES, retryDelay } from "../pushRetry";
import { diffAgainstTask, dropUnmoved, wasSent, type NormalizedComment, type NormalizedIssue } from "../issueMapping";
import type { Noted } from "../../issuePush";
import { patchExternal } from "../issueDigests";
import { saidDescription } from "../issueRestricted";
import { adfLoss } from "./adfLoss";
import { adfToMarkdown } from "./adfToMarkdown";
import * as api from "./jiraApi";
import { markdownToAdf } from "./markdownToAdf";
import {
  JIRA_FIELDS,
  JIRA_SENT,
  bareId,
  browseBase,
  canonicalDescription,
  canonicalLabels,
  canonicalTitle,
  isRestrictedIssue,
  jiraTime,
  digestsOfSeen,
  labelsSeen,
  normalizeJiraComment,
  normalizeJiraIssue,
  pickTransition,
  scopedId,
  seenOf,
  siteKey,
  textHash,
} from "./jiraMapping";
import { withLanded, type IssueProviderAdapter, type ProviderConn } from "./types";

const MINUTE = 60_000;
/** The signature header's method: the only one Jira documents, and the only one trusted. */
const SIGNATURE_METHOD = "sha256";

/** The site a connection is for, as the ids we store name it. */
const siteOf = (conn: ProviderConn): string => siteKey(conn.endpoint?.base_url);
/** The id Jira knows, from one we stored; refused when it is another site's. */
const bare = (conn: ProviderConn, id: string): string => bareId(siteOf(conn), id);

const MAX_COMMENT_PAGES = 20;
/** How long an import waits after a rate limit that did not say. */
const RATE_LIMIT_WAIT_MS = 60_000;

/**
 * An issue and every comment on it, from a read of the issue. A search embeds at most a page of comments and
 * does not say which ones, so when the embedded list is not the whole of it the comments are listed from the
 * first, in order, rather than carried on from where an unknown page stopped.
 */
export async function withComments(conn: ProviderConn, raw: any, now: number = Date.now()): Promise<{ issue: NormalizedIssue; comments: NormalizedComment[] }> {
  const issue = normalizeJiraIssue(raw, { now, site: conn.endpoint?.base_url });
  const embedded = raw?.fields?.comment;
  let rows: any[] = Array.isArray(embedded?.comments) ? [...embedded.comments] : [];
  const total = Number(embedded?.total);
  if (Number.isFinite(total) && rows.length < total) {
    rows = [];
    for (let pages = 0; rows.length < total && pages < MAX_COMMENT_PAGES; pages++) {
      const more = await api.listComments(conn, String(raw.id), rows.length);
      if (!Array.isArray(more?.comments) || more.comments.length === 0) break;
      rows.push(...more.comments);
    }
  }
  return { issue, comments: rows.map((c) => normalizeJiraComment(c, issue.id, { now })) };
}

/** `project = 10000`, from an id the source holds. Anything but digits is no id of ours and is refused. */
function projectJql(projectId: string): string {
  if (!/^\d{1,18}$/.test(projectId)) throw new Error("This Jira source has no project id: remove it and import the project again");
  return `project = ${projectId}`;
}

/** The accounts of the people who can take an issue whose email is one of these: only an exact email counts. */
async function accountFor(conn: ProviderConn, issueId: string, emails: string[]): Promise<string | undefined> {
  for (const email of emails) {
    const wanted = email.toLowerCase();
    const found = await api.searchAssignable(conn, issueId, email);
    const user = (Array.isArray(found) ? found : []).find((u) => typeof u?.emailAddress === "string" && u.emailAddress.toLowerCase() === wanted && u.accountType !== "app");
    if (user?.accountId) return String(user.accountId);
  }
  return undefined;
}

/**
 * Move the issue to our category by a transition, or say why not. `reached` is the status Jira holds once this is done
 * (the one the transition leads to, or the one it was already in), so a push can record it. It is missing when nothing was
 * moved and nothing was left as wanted, and `note` says why.
 */
async function moveStatus(conn: ProviderConn, issueId: string, wanted: string, statusName: string | undefined, read?: any): Promise<{ moved: boolean; note?: string; reached?: string }> {
  const now = read ?? await api.getIssue(conn, issueId, ["status", "resolution"]);
  const status = now?.fields?.status;
  const current = { name: status?.name, categoryKey: status?.statusCategory?.key, resolution: now?.fields?.resolution?.name };
  const choice = pickTransition(await api.listTransitions(conn, issueId), wanted, current, statusName);
  if ("transition" in choice) {
    await api.doTransition(conn, issueId, choice.transition.id);
    const to = choice.transition.to?.id ?? choice.transition.to?.name;
    return { moved: true, reached: to !== undefined ? String(to) : undefined };
  }
  if ("same" in choice) {
    const held = status?.id ?? status?.name;
    return { moved: false, reached: held !== undefined ? String(held) : undefined };
  }
  return { moved: false, note: scrubEndpoint(`${now?.key ?? "The issue"}: ${choice.why}`, conn.endpoint, [conn.token]).slice(0, 480) };
}

/** An issue that was moved to another project than the one imported is not written to, whatever the write is. */
function assertInProject(conn: ProviderConn, head: any, ext: { project_id?: string; identifier?: string }) {
  const now = head?.fields?.project?.id;
  if (ext.project_id && now !== undefined && scopedId(siteOf(conn), now) !== ext.project_id) {
    throw new Error(`${String(head?.key ?? ext.identifier ?? "The issue")} now lives in another Jira project than the one imported, so nothing was sent to it: import its new project, or move it back`);
  }
}

/** The note a task carries while its description is one codecast cannot write back and ours differs from Jira's. */
const lossNote = (key: string, loss: string): string => `${key}: its description holds ${loss}, which codecast cannot write back, so the description was not sent: edit it in Jira`;
/** The note while a title or a description Jira changed since the last read is not overwritten: the next read brings Jira's in. A title's note goes with that read, a description's stays (it is the only
 * word the person gets that their edit was not sent) until the description is edited again or a push of it goes through. */
const movedNote = (key: string, field: "title" | "description"): string => `${key}: its ${field} changed in Jira since it was last read, so the ${field} was not sent: edit it in Jira`;
const LOSS_NOTE = /\S+: its description holds[\s\S]*?edit it in Jira ?/;
const MOVED_DESCRIPTION_NOTE = /\S+: its description changed in Jira[\s\S]*?edit it in Jira ?/;
const MOVED_TITLE_NOTE = /\S+: its title changed in Jira[\s\S]*?edit it in Jira ?/;

export const jiraAdapter: IssueProviderAdapter = {
  id: "jira",
  customEndpoint: true,
  fields: [],
  fieldClock: "provider",
  keepsLocalParent: true,
  idsSharedAcrossWorkspaces: true,
  tracesDescription: true,

  async connect(ctx, scope) {
    const found = await ctx.runQuery(internal.tokenConnectors.tokenConnectionFor, {
      provider: "jira",
      team_id: scope.teamId,
      user_id: scope.userId,
    });
    if (!found) return null;
    const cred: TokenCredential = await ctx.runAction(internal.tokenConnectors.getTokenCredential, { connection_id: String(found.connection_id) });
    // The message names the reconnect and never a secret (readTokenCredential).
    if (!cred.ok) throw new Error(cred.error);
    return { token: cred.token, user: cred.config.email, endpoint: cred.endpoint };
  },

  normalizeIssue: (raw, opts) => normalizeJiraIssue(raw, { deleted: opts?.deleted, actor: opts?.actor, now: opts?.now }),
  normalizeComment: (raw, opts) => normalizeJiraComment(raw, opts?.issue_id ?? String(raw?.issueId ?? ""), opts),

  diff(task, issue, resolved) {
    const diff = diffAgainstTask(task, issue, resolved);
    // An unassign is known by the account id on record (`seen`). The read that lifts a level has no record (the level takes it out), and
    // is an ordinary first read: an issue that shows nobody leaves nobody on the task, and one that shows a person with no account here
    // leaves ours no more than Jira's (its name is the label).
    const was = task.external?.seen?.assignee;
    const ours = !!task.assignee && !task.assignee.startsWith("agent:");
    const unassigned = issue.seen?.assignee === "" && ours;
    const unmapped = !!issue.seen?.assignee && resolved?.assignee === undefined && ours;
    if (diff.assignee === undefined && ((unassigned && was && issue.remote_updated_at >= (task.external?.field_ts?.assignee ?? 0)) || ((unassigned || unmapped) && task.external?.restricted))) diff.assignee = null;
    // Our own write comes back in Jira's spelling. A value that is only ours in that spelling is no edit, so it
    // is left out and the task keeps what its person wrote.
    if (diff.title !== undefined && canonicalTitle(task.title ?? "") === issue.title) delete diff.title;
    if (diff.description !== undefined && canonicalDescription(task.description ?? "") === (issue.description ?? "")) delete diff.description;
    if (diff.labels !== undefined && canonicalLabels(task.labels).slice().sort().join("\n") === canonicalLabels(issue.labels).slice().sort().join("\n")) delete diff.labels;
    // A field a push has in flight shows a value the read cannot judge. A field Jira still holds as we last saw it (or as our push
    // wrote it) brings nothing new: ours stays, the one a refused push could not send, the one a failed push waits to send, the status
    // an In review that the workflow cannot hold stands on. Once Jira's moves it applies, as on Kaneo, whoever else edited the field.
    // A task that was gone and is back in the project was dropped by that read, and `seen` still holds the status it had: its status comes back from Jira.
    // A drop a person made before the issue left is theirs and stays.
    const reopened = !!task.external?.gone && !!task.external?.gone_dropped && task.status === "dropped";
    const applied = dropUnmoved(diff, task, issue, reopened ? new Set(["status"]) : undefined);
    return applied;
  },

  keptNote: (note, pushed) => (note && !pushed.includes("description") ? note.match(MOVED_DESCRIPTION_NOTE)?.[0].trim() : undefined),

  // Jira's description now stands on the task, so the two no longer differ and the note that said the task's holds what Jira cannot carry goes.
  async afterUpdate(ctx, task, _issue, applied) {
    if (applied.description === undefined && applied.title === undefined) return;
    const now = await ctx.db.get(task._id);
    const note: string | undefined = now?.external?.last_error;
    if (!note) return;
    let rest = note;
    if (applied.description !== undefined) rest = rest.replace(LOSS_NOTE, "");
    // The note of a description that was not sent stays for the first read that follows (it replaces a text a person typed). A read that replaces a description Jira said is a change made after the refusal.
    if (applied.description !== undefined && saidDescription(task.external, task.description)) rest = rest.replace(MOVED_DESCRIPTION_NOTE, "");
    if (applied.title !== undefined) rest = rest.replace(MOVED_TITLE_NOTE, "");
    rest = rest.trim();
    if (rest === note.trim()) return;
    await patchExternal(ctx, task._id, { ...now.external, last_error: rest || undefined });
  },

  // Jira rewrites a comment we post (a one-line summary, a list as Jira writes it): the same text in its spelling is the same comment.
  sameComment: (local, remote) => local === remote || canonicalDescription(local) === remote,

  async pushTask(ctx, conn, info, want) {
    const ext = info.external;
    if (!ext.id) return { skipped: "no_issue" };
    // An issue that left the project we hold it under is not ours to write to.
    if (ext.gone) return { skipped: "gone" };
    if (!JIRA_SENT.some((f) => want.has(f))) return { skipped: "nothing_to_push" };
    const id = bare(conn, ext.id);
    // One read first: where the issue lives now, its status, the labels and the description it holds, which a push must not destroy.
    const head = await api.getIssue(conn, id, ["project", "status", "resolution", "summary", "description", "labels", "assignee", "security", "issuerestriction", "updated"]);
    // Raised after the task was last read: nothing of the task goes to an issue that is under a security level. The engine takes the
    // task out then and holds what it was sending for the lift, with the time Jira says the issue last changed (the level's own).
    if (isRestrictedIssue(head?.fields)) return { skipped: "restricted", restricted_at: jiraTime(head?.fields?.updated, Date.now()) };
    const key = String(head?.key ?? ext.identifier ?? "The issue");
    assertInProject(conn, head, ext);
    const notes: string[] = [];
    // The fields asked for that were not sent (the push stamps only what went out: a field Jira moved first, or that would lose content, stays open to the next read).
    const unsent: string[] = [];
    // The fields that went through (or that Jira was found to hold already), in the order they did.
    const landed: string[] = [];
    const fields: Record<string, unknown> = {};
    let update: Record<string, unknown> | undefined;
    // What Jira holds of each field once this push is over, for the fields that really went through (or that Jira was found to hold already).
    const seen: Record<string, string> = {};
    const summary = head?.fields?.summary;
    if (want.has("title") && canonicalTitle(info.title)) {
      if (ext.seen?.title !== undefined && typeof summary === "string" && textHash(summary) !== ext.seen.title && !wasSent(ext, "title", textHash(summary)) && canonicalTitle(info.title) !== summary) {
        // Jira's title moved off the one we last read: the usual rule gives it the win, and the next read brings it in.
        notes.push(movedNote(key, "title"));
        unsent.push("title");
      } else {
        fields.summary = canonicalTitle(info.title);
        seen.title = textHash(fields.summary as string);
      }
    }
    // Markdown cannot say all that ADF can, and a PUT replaces the document whole: a description Jira holds that would not
    // come back whole from Markdown (a macro, a colour, a panel) is left as it is, and the other fields still go. While ours
    // differs from it the note stays on the task (every push says it again), and `seen` records the description Jira holds so
    // that a read of it unchanged is not taken for an edit that replaces ours.
    const loss = adfLoss(head?.fields?.description);
    const jiraHolds = adfToMarkdown(head?.fields?.description);
    // The text as Jira gave it counts as Jira's too: Markdown read from what it cannot carry may not come back from a second pass the same.
    const differs = info.description !== jiraHolds && canonicalDescription(info.description) !== jiraHolds;
    if (loss && differs) {
      notes.push(lossNote(key, loss));
      if (want.has("description")) unsent.push("description");
      // What Jira holds is recorded only where nothing is: a description it holds now that the last read did not see (an edit made
      // there since) stays unrecorded, so the next read brings it in instead of calling it known.
      if (ext.seen?.description === undefined) seen.description = textHash(jiraHolds);
    } else if (want.has("description") && ext.seen?.description !== undefined && differs && textHash(jiraHolds) !== ext.seen.description && !wasSent(ext, "description", textHash(jiraHolds))) {
      // Jira's description moved off the one we last read: the usual rule gives it the win, and the next read brings it in.
      notes.push(movedNote(key, "description"));
      unsent.push("description");
    } else if (want.has("description") && !loss) {
      fields.description = info.description.trim() ? markdownToAdf(info.description) : null;
      seen.description = textHash(canonicalDescription(info.description));
    }
    if (want.has("labels")) {
      // Only what was added or removed since we last saw Jira's set goes out, so a label someone added there meanwhile is not taken off.
      // A task with no record has only what Jira shows now to compare with. The record holds digests: a label is removed only when
      // Jira holds it and the record says we saw it.
      const heldNow = (Array.isArray(head?.fields?.labels) ? head.fields.labels : []).filter((l: unknown): l is string => typeof l === "string");
      const known = ext.seen?.labels !== undefined ? digestsOfSeen(ext.seen.labels) : new Set(heldNow.map(textHash));
      const ours = new Set(canonicalLabels(info.labels));
      const add = [...ours].filter((l) => !known.has(textHash(l)));
      const remove = heldNow.filter((l: string) => known.has(textHash(l)) && !ours.has(l));
      if (add.length > 0 || remove.length > 0) update = { labels: [...add.map((l) => ({ add: l })), ...remove.map((l: string) => ({ remove: l }))] };
      // What WE hold, not what Jira holds now: a label someone added there is then news to the next read, which brings it in, and
      // the next edit of ours leaves it alone instead of taking it off as a label we dropped.
      seen.labels = labelsSeen([...ours]);
    }
    // From here the issue is written: a failure past a write carries what landed (`withLanded`), so the engine stamps it and retries only the rest.
    const held = seenOf(head?.fields ?? {});
    // What Jira held of each field that went through, as this push's own first read showed it: what a read fetched meanwhile can still show.
    // Labels go out as additions and removals: a push that sent none replaced nothing, and a read of what Jira held is still news.
    const only = (record: Record<string, string> | undefined, replacing = false) => {
      const out = Object.fromEntries(landed.filter((f) => record?.[f] !== undefined && !(replacing && f === "labels" && !update)).map((f) => [f, record![f]]));
      return Object.keys(out).length > 0 ? out : undefined;
    };
    try {
      let wrote = false;
      if (Object.keys(fields).length > 0 || update) {
        // Said before it is written, the labels too: an answer that never comes must not make the next edit look like Jira's change, nor lose the words at a later level.
        const texts = { ...("summary" in fields ? { title: [seen.title] } : {}), ...("description" in fields ? { description: [seen.description] } : {}), ...(update ? { labels: (update.labels as Array<{ add?: string }>).flatMap((l) => (l.add ? [textHash(l.add)] : [])) } : {}) };
        const noted: Noted = info.task_id && Object.keys(texts).length > 0 ? await ctx.runMutation(internal.issuePush.noteSent, { task_id: info.task_id, texts, lease: info.lease }) : { sent: {}, wrote: {} };
        // The lease went to another push since this one began: its write is not ours to make (the one that holds it writes what the task holds now).
        if (noted.lost) return { skipped: "lease" };
        try {
          await api.updateIssue(conn, id, fields, {}, update);
        } catch (error) {
          // A refusal that says nothing was written (a 400, a 404) leaves nothing to remember of what this push added (to `sent` and to `wrote_ever`): the same text set in Jira later is
          // Jira's own edit. A digest an earlier write had noted stays, as does everything after a timeout, a 5xx and a 429, which may have written it.
          if (info.task_id && (Object.keys(noted.sent).length > 0 || Object.keys(noted.wrote).length > 0) && error instanceof api.JiraApiError && error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status)) {
            await ctx.runMutation(internal.issuePush.forgetSent, { task_id: info.task_id, sent: noted.sent, wrote: noted.wrote });
          }
          throw error;
        }
        wrote = true;
        if ("summary" in fields) landed.push("title");
        if ("description" in fields) landed.push("description");
      }
      if (want.has("labels")) landed.push("labels");
      if (want.has("assignee")) {
        try {
          if (info.assignee_cleared) {
            await api.assignIssue(conn, id, null);
            seen.assignee = "";
            landed.push("assignee");
            wrote = true;
          } else {
            // Only a person whose email Jira shows can be matched. Anyone else is left as they are.
            const account = await accountFor(conn, id, info.assignee_emails);
            if (account) {
              await api.assignIssue(conn, id, account);
              seen.assignee = account;
              landed.push("assignee");
              wrote = true;
            } else unsent.push("assignee");
          }
        } catch (error) {
          // A failure that waiting can help is thrown for the retry. One that would come back the same must not stop the status move after it, or leave the fields above written and the rest silently undone.
          if (jiraAdapter.pushRetry!(error, 0) !== null) throw error;
          notes.push(`${key}: the assignee was not changed (${error instanceof Error ? error.message : "Jira refused it"})`);
          unsent.push("assignee");
        }
      }
      if (want.has("status")) {
        const moved = await moveStatus(conn, id, info.status, info.status_name, head);
        if (moved.note) {
          notes.push(moved.note);
          unsent.push("status");
        }
        if (moved.moved) {
          wrote = true;
          landed.push("status");
        }
        // A move that was refused leaves Jira where it was. A task that has recorded nothing of its status yet (one just made here) takes
        // the status Jira held when this push looked, so a read of the same issue is not taken for Jira's move.
        const was = head?.fields?.status?.id;
        if (moved.reached !== undefined) seen.status = moved.reached;
        else if (ext.seen?.status === undefined && was !== undefined) seen.status = String(was);
      }
      const recorded = Object.keys(seen).length > 0 ? seen : undefined;
      const replaced = only(held, true);
      const note = notes.join(" ").slice(0, 480);
      const rest = { seen: recorded, ...(unsent.length ? { unsent } : {}), ...(replaced ? { replaced } : {}) };
      if (note) return { pushed: true, refused: { labels: [], note: scrubEndpoint(note, conn.endpoint, [conn.token]) }, ...rest };
      // A push that wrote nothing still says what Jira holds when that is what the task asked for (a status the issue is already in).
      return wrote || recorded ? { pushed: true, ...rest } : { skipped: "nothing_to_push" };
    } catch (error) {
      throw withLanded(error, { fields: landed, seen: only(seen), replaced: only(held, true) });
    }
  },

  // A rate limit, a server error, a timeout or a dropped connection says "not now": the same fields are pushed
  // again after a wait. Any other answer (a 400, a 401, a 404) would come back the same, so it stays on the task.
  pushRetry(error, retries) {
    if (retries >= MAX_PUSH_RETRIES) return null;
    const unreachable = error instanceof OutboundUrlError && /^could not reach /.test(error.message);
    const rejected = error instanceof api.JiraApiError && (error.status === 429 || (error.status >= 500 && error.status <= 599));
    return rejected || unreachable ? retryDelay(error instanceof api.JiraApiError ? error.retryAfterMs : undefined, retries + 1) : null;
  },

  async createIssue(_ctx, conn, source, info) {
    const projectId = bare(conn, source.external_id);
    const project = await api.getProject(conn, projectId);
    // A plain issue type: not a sub-task, and the base of the hierarchy (an Epic sits above it). "Task" when there is one.
    const types: any[] = (Array.isArray(project?.issueTypes) ? project.issueTypes : []).filter((t: any) => !t?.subtask && (t?.hierarchyLevel ?? 0) === 0);
    const type = types.find((t) => String(t?.name).toLowerCase() === "task") ?? types[0];
    if (!type?.id) return { skipped: "no_issue_type" };
    const fields: Record<string, unknown> = { project: { id: projectId }, issuetype: { id: String(type.id) }, summary: canonicalTitle(info.title) || "Untitled" };
    if (info.description.trim()) fields.description = markdownToAdf(info.description);
    if (info.labels.length > 0) fields.labels = canonicalLabels(info.labels);
    // Created before its person is looked up would leave an unassigned issue we never linked, so look them up first.
    const account = info.assignee_emails.length > 0 ? await accountForNew(conn, projectId, info.assignee_emails) : undefined;
    if (account) fields.assignee = { accountId: account };
    const created = await api.createIssue(conn, fields);
    // The status, the assignee and the time the issue has now, as Jira says them: a read of it is then judged like any other (a workflow
    // that starts in a status the task calls backlog or in progress, or a project that gives a new issue a default assignee, is no move of
    // anyone's), and the task's own clock is not what the next reads are held against. An answer that cannot be read leaves both
    // unrecorded, and the first read of the issue records them and moves nothing (`linkedFieldTs`, `dropUnmoved`).
    const made0 = await api.getIssue(conn, created.id, ["status", "updated", "assignee"]).catch(() => undefined);
    // From here the issue exists at Jira, and the task is linked at once from what the create returned: a reconcile or a delivery that comes
    // before the status is moved finds the link instead of importing the issue a second time. The status goes as an ordinary push the engine
    // schedules in the same step as the link (`then`), so it takes the lease, records what it did, says on the task why it could not, and is
    // still there to run if this action dies right after the link.
    const made = {
      id: created.id,
      key: created.key,
      fields: {
        summary: fields.summary,
        // An issue made with no description holds none, and says so: a read of it is then no news about the description.
        description: fields.description ?? null,
        labels: fields.labels ?? [],
        // What Jira says it holds; when it could not be read, the account we asked for, or nothing recorded (a project may have its own default).
        ...(made0 ? { assignee: made0.fields?.assignee ?? null } : account ? { assignee: { accountId: account } } : {}),
        project: { id: projectId, key: source.external_key },
        // An issue whose time could not be read has none: our own clock would be later than Jira's, and the first read of it would be taken for an older one.
        updated: made0?.fields?.updated ?? new Date(0).toISOString(),
        status: made0?.fields?.status ?? { name: "To Do", statusCategory: { key: "new" } },
      },
    };
    return { issue: normalizeJiraIssue(made, { site: conn.endpoint?.base_url }), then: info.status !== "open" ? ["status"] : undefined };
  },

  async pushComment(conn, ext, text) {
    if (!ext.id || ext.gone || !text.trim()) return null;
    const id = bare(conn, ext.id);
    const head = await api.getIssue(conn, id, ["project", "security", "issuerestriction", "updated"]);
    assertInProject(conn, head, ext);
    // The same look a push of fields takes: a level the task has not read yet takes the comment out too.
    if (isRestrictedIssue(head?.fields)) return { restricted_at: jiraTime(head?.fields?.updated, Date.now()) };
    // A post that ends in a timeout, a 5xx or a lost connection may have landed: the error says so, and the comment Jira then delivers is ours (`answer_lost`). A refusal (a 4xx) wrote nothing.
    const created = await api.createComment(conn, id, markdownToAdf(text)).catch((error) => {
      const status = error instanceof api.JiraApiError ? error.status : undefined;
      throw status === undefined || status >= 500 || status === 408 ? Object.assign(error instanceof Error ? error : new Error(String(error)), { answerLost: true }) : error;
    });
    if (!created?.id) return null;
    const base = browseBase(conn.endpoint?.base_url);
    return { id: scopedId(siteOf(conn), created.id), ...(base ? { url: `${base}/browse/${encodeURIComponent(ext.identifier)}?focusedCommentId=${encodeURIComponent(String(created.id))}` } : {}) };
  },

  async verifyWebhook(req) {
    // A missing secret is our deployment's misconfiguration: 500 asks Jira to retry once it is set, where a 401 would say give up.
    if (!req.secret) return { ok: false, status: 500, error: "Webhook not configured" };
    // `X-Hub-Signature: sha256=<hex>`, the HMAC of the exact body under the webhook's secret. A delivery with
    // no signature (a webhook set up without a secret) or another method is refused, never taken on trust.
    const header = req.header("x-hub-signature") ?? "";
    const eq = header.indexOf("=");
    const method = eq > 0 ? header.slice(0, eq).trim().toLowerCase() : "";
    if (method !== SIGNATURE_METHOD || !(await verifyHmacHex(req.rawBody, header.slice(eq + 1), req.secret))) {
      return { ok: false, status: 401, error: "Invalid signature" };
    }
    let payload: any;
    try {
      payload = JSON.parse(req.rawBody);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON" };
    }
    // No replay window: the delivery only makes us read the issue again, and Jira retries for over an hour.
    return { ok: true, payload };
  },

  async pull(conn, source, { since, resume, maxPages }, apply) {
    // Who the credential is, before anything is read or any window moves: a token Jira no longer knows can be answered with an empty
    // search, and a pull that read nothing would be stamped as done.
    const project = bare(conn, source.external_id);
    // Jira's search takes whole minutes. The window starts a minute early, so an issue changed in the minute `since` falls in is not missed.
    // A run that continues keeps the minutes it began with (they ride in the page token), because a page token belongs to one query.
    const carried = /^(\d+):([\s\S]*)$/.exec(resume.after ?? "");
    const minutes = carried ? Number(carried[1]) : since === undefined ? undefined : Math.max(1, Math.ceil((Date.now() - since) / MINUTE)) + 1;
    const jql = `${projectJql(project)}${minutes === undefined ? "" : ` AND updated >= "-${minutes}m"`} ORDER BY updated ASC, key ASC`;
    let token: string | undefined = carried ? carried[2] || undefined : resume.after;
    let known = false;
    for (let page = 0; page < maxPages; page++) {
      try {
        if (!known) await api.myself(conn);
        known = true;
        const result = await api.searchIssues(conn, jql, JIRA_FIELDS, token);
        const now = Date.now();
        for (const raw of Array.isArray(result?.issues) ? result.issues : []) {
          const { issue, comments } = await withComments(conn, raw, now);
          await apply(issue, comments);
        }
        token = result?.isLast === false || (result?.isLast === undefined && result?.nextPageToken) ? result.nextPageToken : undefined;
      } catch (error) {
        // A rate limit says "not now", and a run that starts again at the first page would meet it at the same place for ever on a big
        // project: the run goes on from the page it was reading, after the wait Jira asked for. What the page applied before stays (a read is safe to repeat).
        // The minutes ride only with a page token, which belongs to the query they made: with none the run starts again from `since`, and
        // counts the minutes then. Carried alone they would be counted from the first look, and the window would start too late.
        // The first request of a run with nothing to go on from (the check of who the credential is) is the plain error.
        if (error instanceof api.JiraApiError && error.status === 429 && (known || token !== undefined)) return { next: { after: token === undefined ? undefined : minutes === undefined ? token : `${minutes}:${token}` }, wait: error.retryAfterMs ?? RATE_LIMIT_WAIT_MS };
        throw error;
      }
      if (!token) return {};
    }
    return { next: { after: minutes === undefined ? token : `${minutes}:${token}` } };
  },

  // An issue moved to another project leaves the search of this one and says nothing: ask which of the issues we hold now sit
  // in a project that is not the source's (50 ids to a query, the most a page holds), and apply those as gone.
  async afterPull(ctx, conn, source, _seen, more) {
    // Only when the pull is whole: a pull that goes on elsewhere has not said what it has read, and a failure here must not cost it its place.
    if (more) return;
    const refs = (internal as any).kaneoWebhooks;
    const held: Array<{ id: string; project_id?: string }> = await ctx.runMutation(refs.nextHeldJira, { source_id: source._id });
    const project = bare(conn, source.external_id);
    for (let at = 0; at < held.length; at += api.SEARCH_PAGE) {
      const chunk = held.slice(at, at + api.SEARCH_PAGE);
      try {
        // Jira answers 400 when none of the ids exists or is visible (a chunk of issues all deleted), so a failed chunk marks nothing and the rest goes on.
        const jql = `id in (${chunk.map((h) => bare(conn, h.id)).join(",")}) AND project != ${project}`;
        const found = await api.searchIssues(conn, jql, ["project", "updated", "security", "issuerestriction"]);
        for (const raw of Array.isArray(found?.issues) ? found.issues : []) {
          const mine = chunk.find((h) => h.id === scopedId(siteOf(conn), raw.id));
          if (!mine) continue;
          // An issue that moved AND got a level is no longer ours to keep the content of: that comes out before it is marked gone.
          const restrictedAt = isRestrictedIssue(raw.fields) ? normalizeJiraIssue(raw, { site: conn.endpoint?.base_url }).remote_updated_at : undefined;
          await ctx.runMutation(refs.markJiraGone, { source_id: source._id, issue_id: mine.id, project_id: mine.project_id, ...(restrictedAt !== undefined ? { restricted_at: restrictedAt } : {}) });
        }
      } catch (error) {
        // Never the content of the error: it may hold the address or a message from Jira that names issues.
        console.error(`jira afterPull ${String(source._id)}: a chunk of ${chunk.length} held issues could not be checked${error instanceof api.JiraApiError ? ` (${error.status})` : ""}`);
      }
    }
  },

  async listCandidates(ctx, scope) {
    const conn = await jiraAdapter.connect(ctx, scope);
    if (!conn) return [];
    return await scrubbingErrors(conn.endpoint, [conn.token], async () => {
      const out: Array<{ kind: string; external_id: string; external_key?: string; name: string; url?: string }> = [];
      for (let at = 0, pages = 0; pages < 20; pages++) {
        const res = await api.listProjects(conn, at);
        const values = Array.isArray(res?.values) ? res.values : [];
        for (const p of values) {
          if (!p?.id || p.archived) continue;
          // The key rides along: a push links an issue by it, and a name alone cannot say which project is meant.
          out.push({ kind: "jira_project", external_id: scopedId(siteOf(conn), p.id), external_key: String(p.key ?? ""), name: api.safeLabel(conn, `${p.key} · ${p.name}`) });
        }
        if (res?.isLast !== false || values.length === 0) break;
        at += values.length;
      }
      return out;
    });
  },

  async healthRows(ctx, source) {
    if (!source.team_id) return [];
    return [await ctx.db
      .query("app_installations")
      .withIndex("by_provider_team", (q: any) => q.eq("provider", "jira").eq("team_id", source.team_id))
      .first()];
  },
};

/** The same lookup before an issue exists: assignable users of the project. */
async function accountForNew(conn: ProviderConn, projectId: string, emails: string[]): Promise<string | undefined> {
  for (const email of emails) {
    const found = await api.searchAssignableInProject(conn, projectId, email);
    const user = (Array.isArray(found) ? found : []).find((u) => typeof u?.emailAddress === "string" && u.emailAddress.toLowerCase() === email.toLowerCase() && u.accountType !== "app");
    if (user?.accountId) return String(user.accountId);
  }
  return undefined;
}
