// A webhook for a teammate's pull request reads with the team's GitHub App
// installation and nothing else. Another member's personal token is never
// looked up, with an installation and without one, and the pull request row
// says why the App could not serve so its page can show the install prompt.
// The one fallback a read keeps is the pull request author's own token, for an
// author who owns a linked session. A teammate whose team-visible session is
// linked to the pull request never lends theirs, to any caller.
import { afterEach, describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { forgetRevokedGithubToken } from "./githubApi";
import { getAuthorTokenForPR, processPRSynchronizeEvent, processPROpenedEvent } from "./githubWebhooks";
import { refreshMergeState, refreshMergeStates } from "./prShepherd";
import { tokenForPR } from "./lib/prAppAccess";
import { mirrorDeleteToGitHub, mirrorEditToGitHub, mirrorToGitHub } from "./codeComments";
import { setGithubAppAccess, syncPRFromGitHub } from "./pull_requests";
import { makeFakeDb } from "./testDb";

const REPO = "codecast-sh/codecast";
const MATE_TOKEN = "mate-" + "personal-" + "token";
const APP_TOKEN = "app-" + "installation-" + "token";
const AUTHOR_TOKEN = "author-" + "personal-" + "token";
const VIEWER_TOKEN = "viewer-" + "personal-" + "token";
const INSTALL = { _id: "install_1", team_id: "team_1", installation_id: 7, account_login: "codecast-sh", repository_selection: "all" };
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

type Opts = { installed: boolean; mintFails?: boolean; access?: "none" | "failing"; authorToken?: boolean; sessions?: Array<{ _id: string; user_id: string }> };

// An action context over a fake db: queries and mutations run their real
// handlers, the two network actions are stubbed, and every credential read
// is logged so a test can say which ones happened.
function setup({ installed, mintFails, access, authorToken, sessions }: Opts) {
  const db = makeFakeDb({
    users: [
      { _id: "author", github_username: "author", ...(authorToken ? { github_access_token: AUTHOR_TOKEN } : {}) },
      { _id: "mate", name: "Mate", github_access_token: MATE_TOKEN },
      { _id: "viewer", name: "Viewer", github_access_token: VIEWER_TOKEN },
    ],
    team_memberships: [
      { _id: "m1", user_id: "author", team_id: "team_1", role: "member" },
      { _id: "m2", user_id: "mate", team_id: "team_1", role: "member" },
    ],
    github_app_installations: installed ? [INSTALL] : [],
    conversations: sessions ?? [],
    pull_requests: [{
      _id: "pr_1", team_id: "team_1", github_pr_id: 555, repository: REPO, number: 12, state: "open",
      author_github_username: "author", linked_session_ids: (sessions ?? []).map((c) => c._id), created_at: 1, updated_at: 1,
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
    "githubWebhooks:getAuthorTokenForPR": (a) => call(getAuthorTokenForPR, { db }, a),
    "prShepherd:getPR": async (a) => db._tables.pull_requests.find((p: any) => p._id === a.pr_id) ?? null,
    "prShepherd:applyMergeState": async () => ({ retry: false }),
    "codeComments:recordMirror": async () => null,
    "codeComments:getComment": async (a) => ({ _id: a.comment_id, content: "note", author_user_id: "viewer", pull_request_id: "pr_1" }),
    "reviews:reviewerFor": async (a) => ({ github_token: db._tables.users.find((u: any) => u._id === a.user_id)?.github_access_token ?? null }),
    "githubApp:getInstallationForRepoInTeam": async (a) => db._tables.github_app_installations.find((i: any) => String(i.team_id) === String(a.team_id)) ?? null,
    // With nothing cached and no App key set under test, the mint itself fails.
    "githubApp:getCachedToken": async () => (mintFails ? null : { token: APP_TOKEN, expires_at: Date.now() + 3_600_000 }),
    "githubApi:getPRFiles": async (a) => {
      tokensUsed.push(a.github_access_token);
      return { files: [], additions: 0, deletions: 0, changed_files: 0, commits_count: 0, base_ref: "main" };
    },
    "githubApi:forgetRevokedGithubToken": (a) => call(forgetRevokedGithubToken, { db }, a),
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
  const ctx: any = { db, runQuery: run, runMutation: run, runAction: run, scheduler: { runAfter: async () => {} } } as any;
  return { ctx, db, reads, tokensUsed, row: () => db._tables.pull_requests[0] };
}

const payload = {
  repository: { full_name: REPO },
  sender: { login: "author" },
  pull_request: {
    id: 555, number: 12, title: "t", body: "", draft: false, user: { login: "author" },
    head: { sha: "abc", ref: "fix" }, base: { sha: "def", ref: "main" },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  },
};
const syncEvent = (f: ReturnType<typeof setup>) => call(processPRSynchronizeEvent, f.ctx, { event_id: "event_1" });

describe("a webhook for a teammate's pull request", () => {
  test("reads with the installation token, and never looks up a member's token", async () => {
    const f = setup({ installed: true });
    const result = await syncEvent(f);
    expect(result.success).toBe(true);
    expect(f.tokensUsed).toEqual([APP_TOKEN]);
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
    expect(f.row().github_app_access).toBeUndefined();
  });

  test("with no installation reads nothing, uses no member's token, and records that the App is missing", async () => {
    const f = setup({ installed: false });
    const result = await syncEvent(f);
    expect(result.success).toBe(false);
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
    expect(f.row().github_app_access).toBe("none");
  });

  test("with an installation that cannot mint a token, records it as failing and still uses no member's token", async () => {
    const f = setup({ installed: true, mintFails: true });
    const result = await syncEvent(f);
    expect(result.success).toBe(false);
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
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
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
  });

  test("a newly opened pull request with no installation syncs nothing and says the App is missing", async () => {
    const f = setup({ installed: false });
    await call(processPROpenedEvent, f.ctx, { event_id: "event_1" });
    expect(f.tokensUsed).toEqual([]);
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
    expect(f.row().github_app_access).toBe("none");
  });
});

const B_SESSION = { _id: "conv_b", user_id: "mate" };
const A_SESSION = { _id: "conv_a", user_id: "author" };

describe("the shepherd's token", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  /** The token a merge state refresh reads the pull request with, or null when it reads nothing. */
  async function refreshToken(f: ReturnType<typeof setup>): Promise<string | null> {
    const used = new Set<string>();
    globalThis.fetch = (async (_url: any, init: any) => {
      used.add(init.headers.Authorization.replace("Bearer ", ""));
      return Response.json({ mergeable: true });
    }) as typeof fetch;
    await call(refreshMergeState, f.ctx, { pr_id: "pr_1" });
    expect(used.size).toBeLessThanOrEqual(1);
    return [...used][0] ?? null;
  }

  test("a teammate's team-visible session linked to the pull request never lends their token", async () => {
    const f = setup({ installed: false, sessions: [B_SESSION] });
    expect(await tokenForPR(f.ctx, "pr_1" as any)).toBeNull();
    expect(await refreshToken(f)).toBeNull();
    expect(f.row().github_app_access).toBe("none");
  });

  test("the author's own token is the fallback when the author owns a linked session", async () => {
    const f = setup({ installed: false, authorToken: true, sessions: [B_SESSION, A_SESSION] });
    expect(await refreshToken(f)).toBe(AUTHOR_TOKEN);
  });

  test("the author's token is not lent to a caller that did not ask for the fallback", async () => {
    const f = setup({ installed: false, authorToken: true, sessions: [A_SESSION] });
    expect(await tokenForPR(f.ctx, "pr_1" as any)).toBeNull();
  });

  test("an author with a token but no session of their own on the pull request gets no fallback", async () => {
    const f = setup({ installed: false, authorToken: true, sessions: [B_SESSION] });
    expect(await refreshToken(f)).toBeNull();
  });

  test("an author who never connected GitHub has no fallback", async () => {
    const f = setup({ installed: false, sessions: [A_SESSION] });
    expect(await refreshToken(f)).toBeNull();
  });

  test("the installation comes first and no personal token is read", async () => {
    const f = setup({ installed: true, authorToken: true, sessions: [A_SESSION, B_SESSION] });
    expect(await refreshToken(f)).toBe(APP_TOKEN);
    expect(f.reads).not.toContain("githubWebhooks:getAuthorTokenForPR");
  });
});

describe("what a teammate's linked session can reach", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  function stubFetch() {
    const calls: Array<{ url: string; auth: string; method: string }> = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), auth: init?.headers?.Authorization ?? "", method: init?.method ?? "GET" });
      return Response.json({ id: 9, html_url: "https://github.com/x", base: { ref: "main" }, head: { ref: "fix", sha: "abc" }, mergeable: true, mergeable_state: "clean" });
    }) as typeof fetch;
    return calls;
  }

  test("the merge state of a pull request is read with the author's token or the installation, never the teammate's", async () => {
    const calls = stubFetch();
    const f = setup({ installed: false, authorToken: true, sessions: [B_SESSION, A_SESSION] });
    await call(refreshMergeStates, f.ctx, { pr_ids: ["pr_1"], attempt: 0 });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth === `Bearer ${AUTHOR_TOKEN}`)).toBe(true);
  });

  // Both workers of a two-PR batch miss the cache at once, so that size passes even when the author's token is
  // cached for the batch. Nine PRs make a fifth read come after the first has answered.
  test("a batch reads each pull request with its own author's token, so the other pull requests are skipped, not read as the first author", async () => {
    const calls = stubFetch();
    const f = setup({ installed: false, authorToken: true, sessions: [A_SESSION] });
    f.db._tables.conversations.push(B_SESSION);
    const others = Array.from({ length: 8 }, (_, i) => ({
      _id: `pr_${i + 2}`, team_id: "team_1", github_pr_id: 556 + i, repository: REPO, number: 13 + i, state: "open",
      author_github_username: "someone-else", linked_session_ids: ["conv_b"], created_at: 1, updated_at: 1,
    }));
    f.db._tables.pull_requests.push(...others);
    await call(refreshMergeStates, f.ctx, { pr_ids: ["pr_1", ...others.map((p) => p._id)], attempt: 0 });
    const pulls = calls.map((c) => c.url.match(/\/pulls\/(\d+)$/)?.[1]).filter(Boolean);
    expect(pulls).toEqual(["12"]);
    expect(calls.every((c) => c.auth === `Bearer ${AUTHOR_TOKEN}`)).toBe(true);
  });

  test("a batch under an installation shares its token across the pull requests", async () => {
    const calls = stubFetch();
    const f = setup({ installed: true, sessions: [B_SESSION] });
    f.db._tables.pull_requests.push({
      _id: "pr_2", team_id: "team_1", github_pr_id: 556, repository: REPO, number: 13, state: "open",
      author_github_username: "someone-else", linked_session_ids: [], created_at: 1, updated_at: 1,
    });
    await call(refreshMergeStates, f.ctx, { pr_ids: ["pr_1", "pr_2"], attempt: 0 });
    expect(calls.some((c) => c.url.includes("/pulls/13"))).toBe(true);
    expect(calls.every((c) => c.auth === `Bearer ${APP_TOKEN}`)).toBe(true);
  });

  // The pull request's author holds a token and owns a linked session, the one case the shepherd's read fallback
  // lends it: a mirror acts as the comment's author or the installation, and never takes it.
  const withAuthorFallback = { installed: false, authorToken: true, sessions: [B_SESSION, A_SESSION] };

  test("a comment mirror with no installation posts as the comment's own author, never the teammate or the pull request's author", async () => {
    const calls = stubFetch();
    const f = setup(withAuthorFallback);
    const out = await call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" });
    expect(out.ok).toBe(true);
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${VIEWER_TOKEN}`]);
  });

  test("a comment mirror whose author has no token posts nothing, though the pull request's author could be borrowed", async () => {
    const calls = stubFetch();
    const f = setup(withAuthorFallback);
    const noToken = { ...f.ctx, runQuery: async (ref: any, args: any) => getFunctionName(ref) === "reviews:reviewerFor" ? { github_token: null } : f.ctx.runQuery(ref, args) };
    const out = await call(mirrorToGitHub, noToken, { comment_id: "rc_1", pr_id: "pr_1" });
    expect(out).toEqual({ ok: false, reason: "no_token" });
    expect(calls).toEqual([]);
  });

  test("an edit and a delete mirror act as the comment's author too", async () => {
    const calls = stubFetch();
    const f = setup(withAuthorFallback);
    const edit = { ...f.ctx, runQuery: async (ref: any, args: any) => getFunctionName(ref) === "codeComments:getComment" ? { _id: "rc_1", content: "x", author_user_id: "viewer", pull_request_id: "pr_1", github_comment_id: 7 } : f.ctx.runQuery(ref, args) };
    await call(mirrorEditToGitHub, edit, { comment_id: "rc_1" });
    await call(mirrorDeleteToGitHub, f.ctx, { pr_id: "pr_1", github_comment_id: 7, user_id: "viewer" });
    await call(mirrorDeleteToGitHub, f.ctx, { pr_id: "pr_1", github_comment_id: 8 });
    expect(calls.map((c) => `${c.method} ${c.auth}`)).toEqual([`PATCH Bearer ${VIEWER_TOKEN}`, `DELETE Bearer ${VIEWER_TOKEN}`]);
  });

  test("a comment mirror under an installation posts with the installation", async () => {
    const calls = stubFetch();
    const f = setup({ ...withAuthorFallback, installed: true });
    await call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" });
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${APP_TOKEN}`]);
  });
});

describe("a mirror that GitHub refuses with a revoked token", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const refuse = (status: number, message: string) => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ message }), { status })) as typeof fetch;
  };
  const edit = (f: ReturnType<typeof setup>) => ({ ...f.ctx, runQuery: async (ref: any, args: any) => getFunctionName(ref) === "codeComments:getComment" ? { _id: "rc_1", content: "x", author_user_id: "viewer", pull_request_id: "pr_1", github_comment_id: 7 } : f.ctx.runQuery(ref, args) });
  const viewerToken = (f: ReturnType<typeof setup>) => f.db._tables.users.find((u: any) => u._id === "viewer").github_access_token;
  const forgets = (f: ReturnType<typeof setup>) => f.reads.filter((r) => r === "githubApi:forgetRevokedGithubToken");

  test("forgets the comment author's own token on a 401, for a post, an edit and a delete", async () => {
    for (const run of [
      (f: ReturnType<typeof setup>) => call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" }),
      (f: ReturnType<typeof setup>) => call(mirrorEditToGitHub, edit(f), { comment_id: "rc_1" }),
      (f: ReturnType<typeof setup>) => call(mirrorDeleteToGitHub, f.ctx, { pr_id: "pr_1", github_comment_id: 7, user_id: "viewer" }),
    ]) {
      const f = setup({ installed: false, sessions: [B_SESSION] });
      refuse(401, "Bad credentials");
      expect((await run(f)).ok).toBe(false);
      expect(viewerToken(f)).toBeUndefined();
      expect(f.db._tables.users.find((u: any) => u._id === "mate").github_access_token).toBe(MATE_TOKEN);
      expect(f.db._tables.users.find((u: any) => u._id === "author").github_access_token).toBeUndefined();
    }
  });

  test("keeps the token when the refusal is not a revoked token", async () => {
    const f = setup({ installed: false, sessions: [B_SESSION] });
    refuse(403, "Resource not accessible by integration");
    await call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" });
    refuse(401, "Requires authentication");
    await call(mirrorEditToGitHub, edit(f), { comment_id: "rc_1" });
    expect(forgets(f)).toEqual([]);
    expect(viewerToken(f)).toBe(VIEWER_TOKEN);
  });

  test("never forgets anyone's token when the installation's own token is refused", async () => {
    const f = setup({ installed: true, sessions: [B_SESSION] });
    refuse(401, "Bad credentials");
    await call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" });
    await call(mirrorDeleteToGitHub, f.ctx, { pr_id: "pr_1", github_comment_id: 7, user_id: "viewer" });
    expect(forgets(f)).toEqual([]);
    expect(viewerToken(f)).toBe(VIEWER_TOKEN);
  });

  test("a token a fresh sign-in replaced meanwhile stays", async () => {
    const f = setup({ installed: false, sessions: [B_SESSION] });
    globalThis.fetch = (async () => {
      f.db._tables.users.find((u: any) => u._id === "viewer").github_access_token = "fresh-" + "token";
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    }) as typeof fetch;
    await call(mirrorToGitHub, f.ctx, { comment_id: "rc_1", pr_id: "pr_1" });
    expect(viewerToken(f)).toBe("fresh-" + "token");
  });
});

describe("the pull request row", () => {
  const sync = (f: ReturnType<typeof setup>, extra: Record<string, unknown>) => call(syncPRFromGitHub, { db: f.db }, {
    team_id: "team_1", github_pr_id: 555, repository: REPO, number: 12, title: "t", body: "", state: "open",
    author_github_username: "author", created_at: 1, updated_at: 5, ...extra,
  });

  test("a sync that read with the installation token clears the missing-App state", async () => {
    const f = setup({ installed: true, access: "none" });
    await sync(f, { app_served: true });
    expect(f.row().github_app_access).toBeUndefined();
  });

  test("a sync that did not say the App served leaves the state alone", async () => {
    const f = setup({ installed: true, access: "none" });
    await sync(f, {});
    expect(f.row().github_app_access).toBe("none");
  });
});
