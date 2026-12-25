// A login is not an identity: after a GitHub rename its old name can belong to someone else. The opened and
// synchronize webhooks carry the author's numeric id, and it must reach every step that resolves the author
// from the stored login: the session match at open and the commit linking that follows (`updatePRCommits`).
// Ana (id 100) renamed her account. A stranger (id 200) took "ana" and opens a pull request that holds a commit
// Ana's private session recorded. Nothing of Ana's may link, and a renamed author must still resolve.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { processPRMetaEvent, processPROpenedEvent, processPRSynchronizeEvent, matchPRToConversation } from "./githubWebhooks";
import { updatePRCommits } from "./pull_requests";
import { makeFakeDb } from "./testDb";

const REPO = "codecast-sh/codecast";
const TEAM = "team_1";
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

type Who = { githubLogin: string; githubId: number };

// An action context over a fake db: the matcher and `updatePRCommits` run their real handlers, GitHub is stubbed.
function setup(opts: { rowLogin: string; existingPr?: boolean }) {
  const db = makeFakeDb({
    users: [{ _id: "ana", name: "Ana", github_username: opts.rowLogin, github_id: "100", email: "ana@example.com" }],
    team_memberships: [{ _id: "m1", user_id: "ana", team_id: TEAM, role: "member" }],
    github_app_installations: [{ _id: "install_1", team_id: TEAM, installation_id: 7, account_login: "codecast-sh", repository_selection: "all" }],
    conversations: [{ _id: "conv_ana", user_id: "ana", team_id: TEAM, title: "Ana private", is_private: true, git_branch: "fix-thing", git_remote_url: `git@github.com:${REPO}.git`, updated_at: 1 }],
    file_changes: [{ _id: "fc_1", conversation_id: "conv_ana", commit_hash: SHA.slice(0, 7) }],
    commits: [],
    github_webhook_events: [{ _id: "event_1", processed: false }],
    pull_requests: opts.existingPr
      ? [{ _id: "pr_1", team_id: TEAM, github_pr_id: 555, repository: REPO, number: 12, state: "open", author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1 }]
      : [],
    agent_tasks: [], tasks: [], plans: [], projects: [],
  });
  const scheduler = { runAfter: async () => {} };
  const mutationCtx: any = { db, scheduler };
  const seen: Array<{ name: string; args: any }> = [];
  let payload: any = {};
  const handlers: Record<string, (args: any) => Promise<any>> = {
    "githubWebhooks:getWebhookEvent": async () => ({ _id: "event_1", processed: false, payload: JSON.stringify(payload) }),
    "githubWebhooks:getPRByGithubId": async () => db._tables.pull_requests.find((p: any) => p.github_pr_id === 555) ?? null,
    "githubWebhooks:markEventProcessed": async () => null,
    "githubWebhooks:matchPRToConversation": (a) => call(matchPRToConversation, mutationCtx, a),
    "githubWebhooks:postPRCommentIfNeeded": async () => ({ posted: false }),
    "githubWebhooks:applyPRSynchronize": async () => ({ ok: true }),
    "changeApprovals:gateFor": async () => null,
    "githubApp:getInstallationForRepoInTeam": async () => db._tables.github_app_installations[0],
    "githubApp:getCachedToken": async () => ({ token: "app-" + "installation-" + "token", expires_at: Date.now() + 3_600_000 }),
    "githubApi:getPRFiles": async () => ({ files: [], additions: 0, deletions: 0, changed_files: 0, commits_count: 1, base_ref: "main" }),
    "githubApi:listPRCommits": async () => [{ sha: SHA, message: "fix a thing" }],
    "pull_requests:updatePRFiles": async () => null,
    "pull_requests:updatePRCommits": (a) => call(updatePRCommits, mutationCtx, a),
  };
  const run = async (ref: any, args: any) => {
    const name = getFunctionName(ref);
    seen.push({ name, args });
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected call ${name}`);
    return handler(args);
  };
  const ctx: any = { db, runQuery: run, runMutation: run, runAction: run, scheduler };
  return {
    ctx,
    seen,
    linked: () => db._tables.pull_requests[0]?.linked_session_ids ?? [],
    send: (who: Who) => {
      payload = {
        repository: { full_name: REPO },
        sender: { login: who.githubLogin, id: who.githubId },
        pull_request: {
          id: 555, number: 12, title: "A change", body: "", draft: false, user: { login: who.githubLogin, id: who.githubId },
          head: { sha: SHA, ref: "fix-thing" }, base: { sha: "def", ref: "main" },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        },
      };
    },
  };
}

const STRANGER: Who = { githubLogin: "ana", githubId: 200 };
const RENAMED: Who = { githubLogin: "ana-renamed", githubId: 100 };

describe("a pull request opened by the new owner of an old login", () => {
  test("links no session of the old owner, neither at the match nor at commit linking", async () => {
    const f = setup({ rowLogin: "ana" });
    f.send(STRANGER);
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.seen.some((s) => s.name === "pull_requests:updatePRCommits")).toBe(true);
    expect(f.linked()).toEqual([]);
  });

  test("the match step gets the payload id", async () => {
    const f = setup({ rowLogin: "ana" });
    f.send(STRANGER);
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.seen.find((s) => s.name === "githubWebhooks:matchPRToConversation")?.args.author_github_id).toBe("200");
    expect(f.ctx.db._tables.pull_requests[0].matched_conversation_id ?? null).toBeNull();
  });

  test("the row stores the payload id beside the login", async () => {
    const f = setup({ rowLogin: "ana" });
    f.send(STRANGER);
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.ctx.db._tables.pull_requests[0].author_github_id).toBe("200");
  });

  test("the commit step gets the payload id", async () => {
    const f = setup({ rowLogin: "ana" });
    f.send(STRANGER);
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.seen.find((s) => s.name === "pull_requests:updatePRCommits")?.args.author_github_id).toBe("200");
  });
});

describe("a pull request opened by a renamed author", () => {
  test("the old login on the user row still resolves at the match and at commit linking", async () => {
    const f = setup({ rowLogin: "ana" });
    f.send(RENAMED);
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.linked()).toEqual(["conv_ana"]);
  });
});

describe("a synchronize of a pull request by the new owner of an old login", () => {
  test("the commit step gets the payload id and links no session of the old owner", async () => {
    const f = setup({ rowLogin: "ana", existingPr: true });
    f.send(STRANGER);
    await call(processPRSynchronizeEvent, f.ctx, { event_id: "event_1" });
    expect(f.seen.find((s) => s.name === "pull_requests:updatePRCommits")?.args.author_github_id).toBe("200");
    expect(f.linked()).toEqual([]);
  });

  test("the author's login and id go to the row write together", async () => {
    const f = setup({ rowLogin: "ana", existingPr: true });
    f.send(STRANGER);
    await call(processPRSynchronizeEvent, f.ctx, { event_id: "event_1" });
    const args = f.seen.find((s) => s.name === "githubWebhooks:applyPRSynchronize")?.args;
    expect([args?.author_github_username, args?.author_github_id]).toEqual(["ana", "200"]);
  });

  test("a renamed author's commit links through the id", async () => {
    const f = setup({ rowLogin: "ana", existingPr: true });
    f.send(RENAMED);
    await call(processPRSynchronizeEvent, f.ctx, { event_id: "event_1" });
    expect(f.linked()).toEqual(["conv_ana"]);
  });
});

describe("an edit whose payload names no user", () => {
  // The task its title names links only for an author codecast resolves, so the link says who was looked up.
  const edited = async (rowId?: string) => {
    const f = setup({ rowLogin: "ana", existingPr: true });
    const db = f.ctx.db;
    if (rowId) db._tables.pull_requests[0].author_github_id = rowId;
    db._tables.tasks.push({ _id: "task_1", short_id: "ct-1", user_id: "ana", team_id: TEAM, workspace: "user:ana", title: "Ana's own" });
    db._tables.github_webhook_events[0] = {
      _id: "event_1", processed: false, action: "edited",
      payload: JSON.stringify({ action: "edited", pull_request: { id: 555, number: 12, title: "ct-1", body: "", user: null, head: { sha: SHA, ref: "x" }, base: { sha: "def", ref: "main" } } }),
    };
    await call(processPRMetaEvent, f.ctx, { event_id: "event_1" });
    return db._tables.pull_requests[0].task_ids ?? [];
  };

  test("the stored id decides, never the login someone else took", async () => {
    expect(await edited("100")).toEqual(["task_1"]);
    expect(await edited("200")).toEqual([]);
  });
});
