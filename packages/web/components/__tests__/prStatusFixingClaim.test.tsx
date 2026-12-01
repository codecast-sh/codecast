import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { getFunctionName } from "convex/server";
import { hashToken } from "../../../convex/convex/apiTokens";
import { matchPRToConversation, processCheckRunEvent } from "../../../convex/convex/githubWebhooks";
import { shepherd } from "../../../convex/convex/prCli";
import { makeFakeDb } from "../../../convex/convex/testDb";
import { PrStatusChip } from "../PrStatusChip";
import { ModernBranchChip } from "../inbox/ModernCardParts";

// ct-104108. The pull request chip on a session (inbox card, and the panel
// above the composer) says "fixing failed checks" whenever the PR's checks are
// red. A person reads that as an agent already at work, and decides from it
// whether to ask for the fix themselves. It must be true: the words appear
// only once a shepherd has been handed the failure, and a red PR nobody is
// shepherding says only that its checks failed. The chip is drawn from the
// conversation's pr_status exactly as the backend writes it.

const USER = "user_1";
const TEAM = "team_1";
const CONV = "conv_1";
const TOKEN = "fixing-claim-token";
const REPO = "codecast-sh/codecast";
type Surface = "card" | "panel" | "inbox card";
const SURFACES: Surface[] = ["card", "panel", "inbox card"];
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

async function fixture() {
  const db = makeFakeDb({
    users: [{ _id: USER, name: "Ashot", github_username: "ashot" }],
    api_tokens: [{ _id: "token_1", user_id: USER, token_hash: await hashToken(TOKEN) }],
    team_memberships: [{ _id: "membership_1", user_id: USER, team_id: TEAM, role: "member" }],
    github_app_installations: [{ _id: "install_1", team_id: TEAM, installation_id: 7, account_login: "codecast-sh", repository_selection: "all" }],
    conversations: [{ _id: CONV, user_id: USER, short_id: "jx7test", title: "Fix test", is_private: true, git_branch: "fix-test", git_remote_url: `git@github.com:${REPO}.git` }],
    github_webhook_events: [{ _id: "event_open", processed: false }],
    pull_requests: [], agent_tasks: [], reviews: [], review_comments: [], tasks: [],
  });
  const ctx = { db, scheduler: { runAfter: async (_d: number, fn: any, args: any) => void [getFunctionName(fn), args] } } as any;
  const result = await call(matchPRToConversation, ctx, {
    event_id: "event_open", repository: REPO, pr_number: 12, github_pr_id: 555,
    head_ref: "fix-test", base_ref: "main", head_sha: "abc123", title: "Fix test", body: "",
    author_username: "ashot", created_at: 1, updated_at: 2,
  });
  const pr = () => db._tables.pull_requests.find((row: any) => row._id === result.pr_id);
  const shepherdOn = () => call(shepherd, ctx, { api_token: TOKEN, repository: REPO, number: 12, action: "on", bind_session: "jx7test" });
  const failCheck = async () => {
    const id = await db.insert("github_webhook_events", {
      event_type: "check_run", action: "completed", processed: false, delivery_id: `d-${db._tables.github_webhook_events.length}`,
      payload: JSON.stringify({
        repository: { full_name: REPO }, sender: { login: "github-actions[bot]", type: "Bot" },
        check_run: { id: 991, name: "test", status: "completed", conclusion: "failure", head_sha: "abc123",
          pull_requests: [{ number: 12 }], completed_at: "2026-09-14T10:00:00Z", html_url: "https://github.com/check/991" },
      }),
    });
    return call(processCheckRunEvent, ctx, { event_id: id });
  };
  const chip = async (size: Surface) => {
    const status = (await db.get(CONV)).pr_status;
    expect(status).toBeTruthy();
    const el = size === "inbox card" ? <ModernBranchChip session={{ pr_status: status } as any} showBranch={false} /> : <PrStatusChip status={status} size={size} />;
    return renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>);
  };
  return { pr, shepherdOn, failCheck, chip };
}

describe("the PR chip claims an agent is fixing failed checks only when one is", () => {
  test.each(SURFACES)("red checks on a PR nobody shepherds do not read as being fixed (%s)", async (size) => {
    const f = await fixture();
    await f.failCheck();
    expect(f.pr().shepherd_enabled).toBe(false);
    expect(f.pr().shepherd_wake_count ?? 0).toBe(0);
    const html = await f.chip(size);
    expect(html).not.toContain("fixing");
    expect(html).toContain("failed");
  });

  test.each(SURFACES)("red checks handed to the shepherd read as being fixed (%s)", async (size) => {
    const f = await fixture();
    await f.shepherdOn();
    await f.failCheck();
    expect(f.pr().shepherd_wake_count).toBe(1);
    expect(await f.chip(size)).toContain("fixing failed checks");
  });
});
