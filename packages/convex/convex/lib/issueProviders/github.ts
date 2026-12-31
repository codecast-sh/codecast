// GitHub Issues as an issue provider (docs/architecture/issue-sync.md S5, S6, S12).
//
// The GitHub branch issueSync.ts used to carry, moved whole. The client stays
// in githubIssuesApi.ts against api.github.com. A GitHub connection is an App
// installation whose tokens are minted for github.com, so a custom base URL
// (GitHub Enterprise Server) is not offered here: it needs its own App
// registration and token minting, which is a separate piece of work.

import { internal } from "../../_generated/api";
import * as githubIssuesApi from "../../githubIssuesApi";
import { verifyGithubSignature } from "../hmac";
import { scrubbingErrors } from "../issueEndpoint";
import {
  diffAgainstTask,
  githubStateFor,
  normalizeGithubComment,
  normalizeGithubIssue,
} from "../issueMapping";
import { GITHUB_FIELDS } from "@codecast/shared/contracts/trackerFields";
import type { IssueProviderAdapter } from "./types";
import { getInstallationToken } from "../githubAppToken";

export const githubAdapter: IssueProviderAdapter = {
  id: "github",
  customEndpoint: false,
  fields: GITHUB_FIELDS,
  fieldClock: "provider",

  async connect(ctx, scope) {
    const { repo, teamId, userId } = scope;
    if (!repo) return null;
    const installation = teamId
      ? (await ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository: repo, team_id: teamId })) ??
        (await ctx.runQuery(internal.githubApp.getPersonalInstallationForRepo, { repository: repo, user_id: userId, team_id: teamId }))
      : await ctx.runQuery(internal.githubApp.getInstallationForRepo, { repository: repo, user_id: userId });
    if (!installation) return null;
    const token = await getInstallationToken(ctx, {
      installation_id: installation.installation_id,
    });
    return token?.token ? { token: token.token } : null;
  },

  normalizeIssue(raw, opts) {
    if (!opts?.repo) throw new Error("A GitHub issue is normalized against its repository");
    return normalizeGithubIssue(raw, opts.repo, opts);
  },
  normalizeComment(raw, opts) {
    if (!opts?.issue_id) throw new Error("A GitHub comment is normalized against its issue");
    return normalizeGithubComment(raw, opts.issue_id, opts);
  },
  diff: (task, issue, resolved) => diffAgainstTask(task, issue, resolved),

  async pushTask(_ctx, { token }, info, want) {
    const ext = info.external;
    const patch: githubIssuesApi.GithubIssuePatch = {};
    if (want.has("title")) patch.title = info.title;
    if (want.has("description")) patch.body = info.description;
    if (want.has("status")) Object.assign(patch, githubStateFor(info.status));
    if (want.has("labels")) patch.labels = info.labels;
    if (want.has("assignee")) {
      if (info.assignee_cleared) patch.assignees = [];
      else if (info.assignee_login) patch.assignees = [info.assignee_login];
    }
    if (Object.keys(patch).length === 0) return { skipped: "nothing_to_push" };
    if (!ext.repo || ext.number == null) return { skipped: "no_repo" };
    await githubIssuesApi.updateIssue(token, ext.repo, ext.number, patch);
    return { pushed: true };
  },

  async createIssue(_ctx, { token }, source, info) {
    const created = await githubIssuesApi.createIssue(token, source.external_id, {
      title: info.title,
      body: info.description || undefined,
      labels: info.labels.length > 0 ? info.labels : undefined,
      assignees: info.assignee_login ? [info.assignee_login] : undefined,
    });
    return { issue: normalizeGithubIssue(created, source.external_id) };
  },

  async pushComment({ token }, ext, text) {
    if (!ext.repo || ext.number == null) return null;
    return await githubIssuesApi.createIssueComment(token, ext.repo, ext.number, text);
  },

  async verifyWebhook(req) {
    // Same check, same outcomes as the /api/webhooks/github-app route, so a later
    // switch of that route to this method changes nothing.
    const verdict = await verifyGithubSignature(req.secret, req.rawBody, req.header("x-hub-signature-256"));
    if (verdict === "no_secret") return { ok: false, status: 500, error: "Webhook not configured" };
    if (verdict === "no_signature") return { ok: false, status: 401, error: "Missing signature" };
    if (verdict === "bad_signature") return { ok: false, status: 401, error: "Invalid signature" };
    let payload: any;
    try {
      payload = JSON.parse(req.rawBody);
    } catch {
      return { ok: false, status: 400, error: "Invalid JSON" };
    }
    return { ok: true, payload };
  },

  async pull({ token }, source, { since, resume, maxPages, withoutComments }, apply) {
    const repo = source.external_id;
    const firstPage = Math.max(1, resume.page ?? 1);
    let nextPage: number | undefined;
    for (let page = firstPage; page < firstPage + maxPages; page++) {
      const { issues: rows, raw } = await githubIssuesApi.listIssuesPage(token, repo, { since, page });
      nextPage = undefined;
      for (const row of rows) {
        const issue = normalizeGithubIssue(row, repo);
        // The comment count is free in the list payload, so an issue nobody has
        // commented on costs no extra request.
        const comments = !withoutComments && (row?.comments ?? 0) > 0
          ? (await githubIssuesApi.listIssueComments(token, repo, row.number))
            .map((c: any) => normalizeGithubComment(c, issue.id))
          : [];
        await apply(issue, comments);
      }
      // The page GitHub sent, not what is left after pull requests are dropped.
      if (raw < 100) break;
      nextPage = page + 1;
    }
    return nextPage ? { next: { page: nextPage } } : {};
  },

  async listCandidates(ctx, scope) {
    const installations: any[] = await ctx.runQuery(internal.githubApp.installationsForWork, {
      team_id: scope.teamId,
      user_id: scope.userId,
    });
    const out: Array<{ kind: string; external_id: string; name: string; url?: string }> = [];
    const seen = new Set<string>();
    for (const installation of installations) {
      let repos: Array<{ full_name: string; html_url?: string }> = installation.repositories ?? [];
      if (installation.repository_selection === "all") {
        const token = await getInstallationToken(ctx, {
          installation_id: installation.installation_id,
        });
        repos = await scrubbingErrors(undefined, [token.token], () => githubIssuesApi.listInstallationRepos(token.token));
      }
      for (const repo of repos) {
        if (seen.has(repo.full_name)) continue;
        seen.add(repo.full_name);
        out.push({
          kind: "github_repo",
          external_id: repo.full_name,
          name: repo.full_name,
          url: repo.html_url ?? `https://github.com/${repo.full_name}`,
        });
      }
    }
    return out;
  },

  async healthRows(ctx, source) {
    if (!source.team_id) return [];
    return await ctx.db
      .query("github_app_installations")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", source.team_id))
      .collect();
  },
};
