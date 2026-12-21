// A webhook for a teammate's pull request reads with the team's GitHub App
// installation and nothing else. Another member's personal token is never
// looked up, with an installation and without one, and the pull request row
// says why the App could not serve so its page can show the install prompt.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { processPRSynchronizeEvent, processPROpenedEvent } from "./githubWebhooks";
import { tokenForPR } from "./prShepherd";
import { setGithubAppAccess, syncPRFromGitHub } from "./pull_requests";
import { makeFakeDb } from "./testDb";

const REPO = "codecast-sh/codecast";
const MATE_TOKEN = "mate-" + "personal-" + "token";
const APP_TOKEN = "app-" + "installation-" + "token";
const INSTALL = { _id: "install_1", team_id: "team_1", installation_id: 7, account_login: "codecast-sh", repository_selection: "all" };
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

type Opts = { installed: boolean; mintFails?: boolean; access?: "none" | "failing" };

// An action context over a fake db: queries and mutations run their real
// handlers, the two network actions are stubbed, and every credential read
// is logged so a test can say which ones happened.
function setup({ installed, mintFails, access }: Opts) {
  const db = makeFakeDb({
    users: [
      { _id: "author", github_username: "author" },
      { _id: "mate", name: "Mate", github_access_token: MATE_TOKEN },
    ],
    team_memberships: [
      { _id: "m1", user_id: "author", team_id: "team_1", role: "member" },
      { _id: "m2", user_id: "mate", team_id: "team_1", role: "member" },
    ],
    github_app_installations: installed ? [INSTALL] : [],
    conversations: [],
    pull_requests: [{
      _id: "pr_1", team_id: "team_1", github_pr_id: 555, repository: REPO, number: 12, state: "open",
      author_github_username: "author", linked_session_ids: [], created_at: 1, updated_at: 1,
      ...(access ? { github_app_access: access } : {}),
    }],
    github_webhook_events: [{ _id: "event_1", processed: false }],
  });
  const reads: string[] = [];
  const tokensUsed: string[] = [];
  const handlers: Record<string, (args: any) => Promise<any>> = {
    "githubWebhooks:getWebhookEvent": async () => ({ _id: "event_1", processed: false, payload: JSON.stringify(payload) }),
    "githubWebhooks:getPRByGithubId": async () => db._tables.pull_requests[0],
    "githubWebhooks:markEventProcessed": async () => null,
    "githubWebhooks:matchPRToConversation": async () => ({ matched_conversation_id: null, pr_id: "pr_1", team_id: "team_1" }),
    "changeApprovals:gateFor": async () => null,
    "githubApi:listPRCommits": async () => [],
    "pull_requests:updatePRCommits": async () => null,
    "githubWebhooks:applyPRSynchronize": async () => ({ ok: true }),
    "githubWebhooks:getTokenForPR": async () => MATE_TOKEN,
    "githubApp:getInstallationForRepoInTeam": async (a) => db._tables.github_app_installations.find((i: any) => String(i.team_id) === String(a.team_id)) ?? null,
    "githubApp:getInstallationToken": async () => {
      if (mintFails) throw new Error("GitHub returned 401");
      return { token: APP_TOKEN };
    },
    "githubApi:getPRFiles": async (a) => {
      tokensUsed.push(a.github_access_token);
      return { files: [], additions: 0, deletions: 0, changed_files: 0, commits_count: 0, base_ref: "main" };
    },
    "pull_requests:setGithubAppAccess": (a) => call(setGithubAppAccess, { db }, a),
    "pull_requests:updatePRFiles": async () => null,
  };
  const run = async (ref: any, args: any) => {
    const name = getFunctionName(ref);
    reads.push(name);
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected call ${name}`);
    return handler(args);
  };
  const ctx = { db, runQuery: run, runMutation: run, runAction: run, scheduler: { runAfter: async () => {} } } as any;
  return { ctx, db, reads, tokensUsed, row: () => db._tables.pull_requests[0] };
}

const payload = {
  repository: { full_name: REPO },
  sender: { login: "author" },
  pull_request: {
    id: 555, number: 12, title: "t", body: "", draft: false, user: { login: "author" },
    head: { sha: "abc", ref: "fix" }, base: { sha: "def", ref: "main" },
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  },
};
const syncEvent = (f: ReturnType<typeof setup>) => call(processPRSynchronizeEvent, f.ctx, { event_id: "event_1" });

describe("a webhook for a teammate's pull request", () => {
  test("reads with the installation token, and never looks up a member's token", async () => {
    const f = setup({ installed: true });
    const result = await syncEvent(f);
    expect(result.success).toBe(true);
    expect(f.tokensUsed).toEqual([APP_TOKEN]);
    expect(f.reads).not.toContain("githubWebhooks:getTokenForPR");
    expect(f.row().github_app_access).toBeUndefined();
  });

  test("with no installation reads nothing, uses no member's token, and records that the App is missing", async () => {
    const f = setup({ installed: false });
    const result = await syncEvent(f);
    expect(result.success).toBe(false);
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getTokenForPR");
    expect(f.row().github_app_access).toBe("none");
  });

  test("with an installation that cannot mint a token, records it as failing and still uses no member's token", async () => {
    const f = setup({ installed: true, mintFails: true });
    const result = await syncEvent(f);
    expect(result.success).toBe(false);
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getTokenForPR");
    expect(f.row().github_app_access).toBe("failing");
  });

  test("an App that serves again clears the state", async () => {
    const f = setup({ installed: true, access: "none" });
    await syncEvent(f);
    expect(f.tokensUsed).toEqual([APP_TOKEN]);
    expect(f.row().github_app_access).toBeUndefined();
  });

  test("a state that is already right is not rewritten", async () => {
    const f = setup({ installed: false, access: "none" });
    await syncEvent(f);
    expect(f.reads).not.toContain("pull_requests:setGithubAppAccess");
  });

  test("a newly opened pull request syncs its files with the installation token only", async () => {
    const f = setup({ installed: true });
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.tokensUsed).toEqual([APP_TOKEN]);
    expect(f.reads).not.toContain("githubWebhooks:getTokenForPR");
  });

  test("a newly opened pull request with no installation syncs nothing and says the App is missing", async () => {
    const f = setup({ installed: false });
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getTokenForPR");
    expect(f.row().github_app_access).toBe("none");
  });
});

describe("the shepherd's token", () => {
  test("with no installation falls back to a linked session owner only, never another member", async () => {
    const f = setup({ installed: false });
    const inner = f.ctx.runQuery;
    // No session is linked, so getTokenForPR (the linked owners') answers nothing.
    const ctx = { ...f.ctx, runQuery: async (ref: any, args: any) => getFunctionName(ref) === "prShepherd:getPR" ? f.row() : getFunctionName(ref) === "githubWebhooks:getTokenForPR" ? null : inner(ref, args) };
    expect(await call(tokenForPR, ctx, { pr_id: "pr_1" })).toBeNull();
    expect(f.row().github_app_access).toBe("none");
  });
});

describe("the pull request row", () => {
  test("a sync that ran on an installation token clears the missing-App state", async () => {
    const f = setup({ installed: true, access: "none" });
    await call(syncPRFromGitHub, { db: f.db }, {
      team_id: "team_1", github_pr_id: 555, repository: REPO, number: 12, title: "t", body: "", state: "open",
      author_github_username: "author", created_at: 1, updated_at: 5,
    }).catch(() => {});
    expect(f.row().github_app_access).toBeUndefined();
  });
});
