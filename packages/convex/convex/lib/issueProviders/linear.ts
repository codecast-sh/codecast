// Linear as an issue provider (docs/architecture/issue-sync.md S5, S6, S12).
//
// Every method here is the Linear branch issueSync.ts used to carry, moved
// whole: same calls, same order, same reason codes. The API client stays in
// linearApi.ts and its fixed endpoint is untouched; a Linear connection holds
// an OAuth token that is valid at api.linear.app only, so it takes no custom
// base URL or headers.

import { internal } from "../../_generated/api";
import * as linearApi from "../../linearApi";
import { verifyHmacHex } from "../hmac";
import { scrubbingErrors } from "../issueEndpoint";
import { resolveLinearLabelIds } from "../issueSyncAccess";
import {
  diffAgainstTask,
  linearPriorityFor,
  linearStateFor,
  normalizeLinearComment,
  normalizeLinearIssue,
} from "../issueMapping";
import { LINEAR_FIELDS } from "@codecast/shared/contracts/trackerFields";
import type { IssueProviderAdapter } from "./types";

/** Linear stamps a delivery's age into the signed body; older than this is a replay. */
const REPLAY_WINDOW_MS = 60_000;

export const linearAdapter: IssueProviderAdapter = {
  id: "linear",
  customEndpoint: false,
  fields: LINEAR_FIELDS,
  fieldClock: "provider",

  async connect(ctx, scope) {
    // Refreshes an expiring or unknown-age token first (Linear rotates 24h
    // tokens). A missing connection is null like GitHub's; a refresh refusal
    // is thrown so the source's last_error says "reconnect", not "401".
    const res = await ctx.runAction(internal.oauthConnectors.getFreshAccessToken, {
      provider: "linear",
      team_id: scope.teamId,
      user_id: scope.userId,
    });
    if (res.ok && res.token) return { token: res.token };
    if (res.error?.startsWith("no_connection")) return null;
    throw new Error(res.error ?? "Linear token refresh failed");
  },

  normalizeIssue: (raw, opts) => normalizeLinearIssue(raw, opts),
  normalizeComment: (raw, opts) => normalizeLinearComment(raw, opts),
  diff: (task, issue, resolved) => diffAgainstTask(task, issue, resolved),

  async pushTask(_ctx, { token }, info, want) {
    const ext = info.external;
    const input: linearApi.LinearIssueInput = {};
    if (want.has("title")) input.title = info.title;
    if (want.has("description")) input.description = info.description;
    if (want.has("priority")) input.priority = linearPriorityFor(info.priority);
    if (want.has("status") && ext.team_id) {
      const states = await linearApi.fetchWorkflowStates(token, ext.team_id);
      const state = linearStateFor(info.status, states, info.status_name);
      if (state) input.stateId = state.id;
    }
    let refused: string[] = [];
    if (want.has("labels") && ext.team_id) {
      const labels = await resolveLinearLabelIds(token, ext.team_id, info.labels);
      input.labelIds = labels.ids;
      refused = labels.refused;
    }
    if (want.has("assignee")) {
      if (info.assignee_cleared) input.assigneeId = null;
      else if (info.assignee_emails.length > 0) {
        const user = await linearApi.findUserByEmail(token, info.assignee_emails);
        if (user) input.assigneeId = user.id;
      }
    }
    // A parent with no Linear twin is undefined: the issue keeps whatever
    // parent it has, because we cannot name the new one to Linear.
    if (want.has("parent_id") && info.parent_issue_id !== undefined) input.parentId = info.parent_issue_id;
    if (Object.keys(input).length === 0) return { skipped: "nothing_to_push" };
    await linearApi.updateIssue(token, ext.id, input);
    if (refused.length > 0) {
      return { pushed: true, refused: { labels: refused, note: `Linear kept these labels off ${ext.identifier}: ${refused.join(", ")}` } };
    }
    return { pushed: true };
  },

  async createIssue(_ctx, { token }, source, info) {
    const teamId = source.kind === "linear_team" ? source.external_id : source.external_key;
    if (!teamId) return { skipped: "no_linear_team" };
    const input: linearApi.LinearIssueInput = {
      teamId,
      title: info.title,
      description: info.description || undefined,
      priority: linearPriorityFor(info.priority),
    };
    if (source.kind === "linear_project") input.projectId = source.external_id;
    if (info.parent_issue_id) input.parentId = info.parent_issue_id;
    const states = await linearApi.fetchWorkflowStates(token, teamId);
    const state = linearStateFor(info.status, states);
    if (state) input.stateId = state.id;
    if (info.labels.length > 0) input.labelIds = (await resolveLinearLabelIds(token, teamId, info.labels)).ids;
    if (info.assignee_emails.length > 0) {
      const user = await linearApi.findUserByEmail(token, info.assignee_emails);
      if (user) input.assigneeId = user.id;
    }
    return { issue: normalizeLinearIssue(await linearApi.createIssue(token, input)) };
  },

  async pushComment({ token }, ext, text) {
    return await linearApi.createComment(token, ext.id, text);
  },

  async verifyWebhook(req) {
    // Missing secret is OUR misconfiguration, not a bad caller: 500 asks Linear
    // to retry once it is set, where a 401 would tell it to give up for good.
    if (!req.secret) return { ok: false, status: 500, error: "Webhook not configured" };
    // HMAC SHA-256 of the raw body under the secret, hex, in the `Linear-Signature` header.
    // The same check as linearWebhooks.verifyLinearSignature; that module defines
    // functions at load, so an adapter cannot import it without a cycle.
    if (!(await verifyHmacHex(req.rawBody, req.header("linear-signature"), req.secret, req.previousSecret))) {
      return { ok: false, status: 401, error: "Invalid signature" };
    }
    let payload: any;
    try {
      payload = JSON.parse(req.rawBody);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON" };
    }
    // Replay window. The signature alone would let a captured delivery be
    // replayed forever; Linear signs the timestamp INTO the body, so a stale
    // one cannot be rewritten without breaking the HMAC.
    const ts = Number(payload?.webhookTimestamp);
    if (!Number.isFinite(ts) || Math.abs((req.now ?? Date.now()) - ts) > REPLAY_WINDOW_MS) {
      return { ok: false, status: 401, error: "Stale timestamp" };
    }
    return { ok: true, payload };
  },

  async pull({ token }, source, { since, resume, maxPages, withoutComments }, apply) {
    let after: string | undefined = resume.after;
    let more = false;
    for (let page = 0; page < maxPages; page++) {
      more = false;
      const result = await linearApi.fetchIssuesPage(token, {
        projectId: source.kind === "linear_project" ? source.external_id : undefined,
        teamId: source.kind === "linear_team" ? source.external_id : undefined,
        updatedAfter: since,
        after,
        withComments: !withoutComments,
      });
      for (const node of result.nodes) {
        const issue = normalizeLinearIssue(node);
        const comments = (node?.comments?.nodes ?? []).map((c: any) =>
          normalizeLinearComment(c, { issue_id: issue.id }));
        await apply(issue, comments);
      }
      if (!result.hasNextPage || !result.endCursor) break;
      after = result.endCursor;
      more = true;
    }
    return more && after ? { next: { after } } : {};
  },

  async listCandidates(ctx, scope) {
    const conn = await linearAdapter.connect(ctx, scope);
    if (!conn) return [];
    const [teams, projects] = await scrubbingErrors(conn.endpoint, [conn.token], () =>
      Promise.all([linearApi.fetchTeams(conn.token), linearApi.fetchProjects(conn.token)]),
    );
    return [
      ...teams.map((t) => ({ kind: "linear_team", external_id: t.id, external_key: t.key, name: `${t.key} · ${t.name}` })),
      ...projects.map((p) => ({
        kind: "linear_project",
        external_id: p.id,
        // The project's team key is what a push needs to create an issue.
        external_key: p.teams?.nodes?.[0]?.id,
        name: p.name,
        url: p.url,
      })),
    ];
  },

  async healthRows(ctx, source) {
    if (!source.team_id) return [];
    return [await ctx.db
      .query("app_installations")
      .withIndex("by_provider_team", (q: any) => q.eq("provider", "linear").eq("team_id", source.team_id))
      .first()];
  },
};
