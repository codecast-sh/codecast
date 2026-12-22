// Jira Cloud as an issue provider (docs/architecture/issue-sync.md S12, S14).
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
// Jira Data Center speaks REST v2 with a personal access token and wiki markup.
// Its webhooks carry no signature in the public documentation, which refuses
// them here, so only Cloud is built; the transport and the mapping are the seam.

import { internal } from "../../_generated/api";
import type { TokenCredential } from "../../tokenConnectors";
import { verifyHmacHex } from "../hmac";
import { scrubEndpoint, scrubbingErrors } from "../issueEndpoint";
import { OutboundUrlError } from "../outboundUrlGuard";
import { MAX_PUSH_RETRIES, retryDelay } from "../pushRetry";
import { diffAgainstTask, type NormalizedComment, type NormalizedIssue } from "../issueMapping";
import * as api from "./jiraApi";
import { markdownToAdf } from "./markdownToAdf";
import {
  JIRA_FIELDS,
  canonicalDescription,
  canonicalLabels,
  canonicalTitle,
  normalizeJiraComment,
  normalizeJiraIssue,
  pickTransition,
} from "./jiraMapping";
import type { IssueProviderAdapter, ProviderConn } from "./types";

const MINUTE = 60_000;
/** The signature header's method: the only one Jira documents, and the only one trusted. */
const SIGNATURE_METHOD = "sha256";

/** An issue and every comment on it, from a read of the issue (its embedded comment page, and the rest when it was cut). */
export async function withComments(conn: ProviderConn, raw: any, now: number = Date.now()): Promise<{ issue: NormalizedIssue; comments: NormalizedComment[] }> {
  const issue = normalizeJiraIssue(raw, { now, site: conn.endpoint?.base_url });
  const embedded = raw?.fields?.comment;
  const rows: any[] = Array.isArray(embedded?.comments) ? [...embedded.comments] : [];
  const total = Number(embedded?.total);
  // The embedded page can be cut short: read on from where it stopped, a bounded number of pages.
  for (let pages = 0; Number.isFinite(total) && rows.length < total && pages < 20; pages++) {
    const more = await api.listComments(conn, issue.id, rows.length);
    if (!Array.isArray(more?.comments) || more.comments.length === 0) break;
    rows.push(...more.comments);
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
 * Move the issue to our category by a transition, or say why not. Returns the
 * note for the task when nothing was moved, and undefined when it was or
 * there was nothing to do.
 */
async function moveStatus(conn: ProviderConn, issueId: string, wanted: string, statusName: string | undefined): Promise<{ moved: boolean; note?: string }> {
  const now = await api.getIssue(conn, issueId, ["status", "resolution"]);
  const status = now?.fields?.status;
  const current = { name: status?.name, categoryKey: status?.statusCategory?.key, resolution: now?.fields?.resolution?.name };
  const choice = pickTransition(await api.listTransitions(conn, issueId), wanted, current, statusName);
  if ("transition" in choice) {
    await api.doTransition(conn, issueId, choice.transition.id);
    return { moved: true };
  }
  if ("same" in choice) return { moved: false };
  return { moved: false, note: scrubEndpoint(`${now?.key ?? "The issue"}: ${choice.why}`, conn.endpoint, [conn.token]).slice(0, 480) };
}

export const jiraAdapter: IssueProviderAdapter = {
  id: "jira",
  customEndpoint: true,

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
    // Our own write comes back in Jira's spelling. A value that is only ours in that spelling is no edit, so it
    // is left out and the task keeps what its person wrote.
    if (diff.title !== undefined && canonicalTitle(task.title ?? "") === issue.title) delete diff.title;
    if (diff.description !== undefined && canonicalDescription(task.description ?? "") === (issue.description ?? "")) delete diff.description;
    if (diff.labels !== undefined && canonicalLabels(task.labels).slice().sort().join("\n") === canonicalLabels(issue.labels).slice().sort().join("\n")) delete diff.labels;
    return diff;
  },

  async pushTask(_ctx, conn, info, want) {
    const ext = info.external;
    if (!ext.id) return { skipped: "no_issue" };
    const fields: Record<string, unknown> = {};
    if (want.has("title") && canonicalTitle(info.title)) fields.summary = canonicalTitle(info.title);
    if (want.has("description")) fields.description = info.description.trim() ? markdownToAdf(info.description) : null;
    if (want.has("labels")) fields.labels = canonicalLabels(info.labels);
    let wrote = false;
    if (Object.keys(fields).length > 0) {
      await api.updateIssue(conn, ext.id, fields);
      wrote = true;
    }
    if (want.has("assignee")) {
      if (info.assignee_cleared) {
        await api.assignIssue(conn, ext.id, null);
        wrote = true;
      } else {
        // Only a person whose email Jira shows can be matched. Anyone else is left as they are.
        const account = await accountFor(conn, ext.id, info.assignee_emails);
        if (account) {
          await api.assignIssue(conn, ext.id, account);
          wrote = true;
        }
      }
    }
    let note: string | undefined;
    if (want.has("status")) {
      const moved = await moveStatus(conn, ext.id, info.status, info.status_name);
      note = moved.note;
      if (moved.moved) wrote = true;
    }
    if (note) return { pushed: true, refused: { labels: [], note } };
    return wrote ? { pushed: true } : { skipped: "nothing_to_push" };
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
    const projectId = source.external_id;
    const project = await api.getProject(conn, projectId);
    const types: any[] = Array.isArray(project?.issueTypes) ? project.issueTypes.filter((t: any) => !t?.subtask) : [];
    const type = types.find((t) => String(t?.name).toLowerCase() === "task") ?? types[0];
    if (!type?.id) return { skipped: "no_issue_type" };
    const fields: Record<string, unknown> = { project: { id: projectId }, issuetype: { id: String(type.id) }, summary: canonicalTitle(info.title) || "Untitled" };
    if (info.description.trim()) fields.description = markdownToAdf(info.description);
    if (info.labels.length > 0) fields.labels = canonicalLabels(info.labels);
    // Created before its person is looked up would leave an unassigned issue we never linked, so look them up first.
    const account = info.assignee_emails.length > 0 ? await accountForNew(conn, projectId, info.assignee_emails) : undefined;
    if (account) fields.assignee = { accountId: account };
    const created = await api.createIssue(conn, fields);
    // A new issue starts in the workflow's first status. Moving it on is best effort: no transition is no error.
    await moveStatus(conn, created.id, info.status, undefined).catch((error) => {
      if (!(error instanceof api.JiraApiError)) throw error;
    });
    return { issue: normalizeJiraIssue(await api.getIssue(conn, created.id, JIRA_FIELDS), { site: conn.endpoint?.base_url }) };
  },

  async pushComment(conn, ext, text) {
    if (!ext.id || !text.trim()) return null;
    const created = await api.createComment(conn, ext.id, markdownToAdf(text));
    if (!created?.id) return null;
    const base = conn.endpoint?.base_url;
    return { id: String(created.id), ...(base ? { url: `${base}/browse/${encodeURIComponent(ext.identifier)}?focusedCommentId=${encodeURIComponent(String(created.id))}` } : {}) };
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
    // Jira's search takes whole minutes. The window starts a minute early, so an issue changed in the minute `since` falls in is not missed.
    const window = since === undefined ? "" : ` AND updated >= "-${Math.max(1, Math.ceil((Date.now() - since) / MINUTE)) + 1}m"`;
    const jql = `${projectJql(source.external_id)}${window} ORDER BY updated ASC, key ASC`;
    let token: string | undefined = resume.after;
    for (let page = 0; page < maxPages; page++) {
      const result = await api.searchIssues(conn, jql, JIRA_FIELDS, token);
      const now = Date.now();
      for (const raw of Array.isArray(result?.issues) ? result.issues : []) {
        const { issue, comments } = await withComments(conn, raw, now);
        await apply(issue, comments);
      }
      token = result?.isLast === false || (result?.isLast === undefined && result?.nextPageToken) ? result.nextPageToken : undefined;
      if (!token) return {};
    }
    return { next: { after: token } };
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
          out.push({ kind: "jira_project", external_id: String(p.id), external_key: String(p.key ?? ""), name: api.safeLabel(conn, `${p.key} · ${p.name}`) });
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
