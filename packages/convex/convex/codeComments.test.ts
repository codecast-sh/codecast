import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { goesOutAsPageComment } from "./lib/prPageComments";
import { create, handedOffAndResolved, listForFile, mirrorToGitHub, remove, resolve, unresolve, update } from "./codeComments";

const USER = "user_1" as any;
const OTHER = "user_2" as any;
const TEAM = "team_1" as any;
const CONV = "conv_1" as any;
const PR = "pr_1" as any;
const HEAD = "abcdef1234567890abcdef1234567890abcdef12";

function context(user: string | null, seed: Record<string, any[]> = {}) {
  const scheduled: Array<{ delay: number; reference: any; args: any }> = [];
  const db = makeFakeDb({
    users: [{ _id: USER, name: "Ashot" }, { _id: OTHER, name: "Sam" }],
    team_memberships: [
      { _id: "m1", user_id: USER, team_id: TEAM },
      { _id: "m2", user_id: OTHER, team_id: TEAM },
    ],
    github_app_installations: [
      { _id: "inst_1", team_id: TEAM, installation_id: 7, account_login: "codecast-sh", repository_selection: "all" },
    ],
    conversations: [{ _id: CONV, user_id: USER, is_private: true, session_id: "sess-1", title: "Git backend" }],
    pull_requests: [
      {
        _id: PR, team_id: TEAM, repository: "codecast-sh/codecast", number: 12, title: "PR", state: "open",
        head_sha: HEAD, head_ref: "b", author_github_username: "ashot", linked_session_ids: [],
        created_at: 1, updated_at: 2,
        files: [{ filename: "src/foo.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }],
      },
    ],
    review_comments: [],
    external_events: [],
    tasks: [],
    managed_sessions: [],
    ...seed,
  });
  return {
    db,
    auth: { async getUserIdentity() { return user ? { subject: `${user}|session` } : null; } },
    scheduler: {
      async runAfter(delay: number, reference: any, args: any) { scheduled.push({ delay, reference, args }); },
    },
    _scheduled: scheduled,
  } as any;
}

describe("codeComments.create", () => {
  test("writes a codecast comment, records the event and queues the mirror", async () => {
    const ctx = context(USER);
    const result = await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      ref: HEAD,
      file_path: "src/foo.ts",
      line_number: 42,
      content: "this leaks on the error path",
      conversation_ref: "sess-1",
    });

    const comment = ctx.db._tables.review_comments[0];
    expect(comment).toMatchObject({
      repository: "codecast-sh/codecast",
      ref: HEAD,
      file_path: "src/foo.ts",
      line_number: 42,
      author_user_id: USER,
      author_kind: "user",
      codecast_origin: true,
      conversation_id: CONV,
      resolved: false,
    });
    expect(result.comment_id).toBe(comment._id);

    const event = ctx.db._tables.external_events[0];
    expect(event).toMatchObject({
      kind: "code_comment",
      source: "codecast",
      team_id: TEAM,
      title: "src/foo.ts:42",
      summary: "this leaks on the error path",
      // The row paints only what it stores: a name for the face, not a bare id.
      actor_user_id: USER,
      actor_login: "Ashot",
      conversation_id: CONV,
      comment_id: comment._id,
    });

    // The file sits in an open pull request, so the comment is mirrored there.
    expect(comment.pull_request_id).toBe(PR);
    const mirror = ctx._scheduled.find((s: any) => s.args?.comment_id === comment._id);
    expect(mirror.args).toMatchObject({ comment_id: comment._id, pr_id: PR });
  });

  test("a comment on the pull request itself needs no file and still mirrors", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      content: "rebased and green now",
      pull_request_id: PR,
    });

    const comment = ctx.db._tables.review_comments[0];
    expect(comment.file_path).toBeUndefined();
    expect(comment.pull_request_id).toBe(PR);
    // The title names the pull request, and the number gives the row its link.
    expect(ctx.db._tables.external_events[0]).toMatchObject({ title: "PR #12: PR", pr_number: 12 });

    // It mirrors as a GitHub issue comment on the PR, not a line comment.
    expect(ctx._scheduled[0].args).toMatchObject({ comment_id: comment._id, pr_id: PR });
  });

  test("the event keeps the whole comment, not its first line and a half", async () => {
    const ctx = context(USER);
    const content =
      "CI failed on the two scope audits (simulation scope, network scope) because the new route was not classified. " +
      "Classified it as a read-only action and pushed the fix.";
    await (create as any)._handler(ctx, { repository: "codecast-sh/codecast", content, pull_request_id: PR });
    expect(ctx.db._tables.external_events[0].summary).toBe(content);
  });

  test("an unanchored comment naming no pull request stays inside codecast", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      content: "a thought about this repo",
    });
    expect(ctx._scheduled).toHaveLength(0);
    expect(ctx.db._tables.review_comments[0].pull_request_id).toBeUndefined();
  });

  test("an agent's comment says so", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "src/foo.ts",
      content: "fixed in the next push",
      author_kind: "agent",
    });
    expect(ctx.db._tables.review_comments[0].author_kind).toBe("agent");
  });

  test("mirror false keeps the comment inside codecast", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "src/foo.ts",
      content: "note to self",
      mirror: false,
    });
    expect(ctx._scheduled).toHaveLength(0);
    expect(ctx.db._tables.review_comments[0].pull_request_id).toBeUndefined();
  });

  test("a file no open pull request touches is not mirrored", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "docs/unrelated.md",
      content: "typo here",
    });
    expect(ctx._scheduled).toHaveLength(0);
  });

  test("a repository nobody installed the app on is refused", async () => {
    const ctx = context(USER, { github_app_installations: [] });
    await expect(
      (create as any)._handler(ctx, { repository: "someone/else", file_path: "a.ts", content: "hi" }),
    ).rejects.toThrow("No GitHub App installation covers someone/else");
  });

  test("a stranger to the team is refused", async () => {
    const ctx = context("user_3", { team_memberships: [{ _id: "m1", user_id: USER, team_id: TEAM }] });
    await expect(
      (create as any)._handler(ctx, { repository: "codecast-sh/codecast", file_path: "a.ts", content: "hi" }),
    ).rejects.toThrow("Forbidden");
  });

  test("a reply inherits its parent's pull request and ref", async () => {
    const ctx = context(USER, {
      review_comments: [
        {
          _id: "rc_parent", pull_request_id: PR, repository: "codecast-sh/codecast", ref: HEAD,
          file_path: "src/foo.ts", line_number: 42, content: "this leaks", resolved: false,
          created_at: 1, author_github_username: "samvit", author_kind: "github",
        },
      ],
    });
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "src/foo.ts",
      line_number: 42,
      content: "fixed, thanks",
      parent_id: "rc_parent",
      mirror: false,
    });
    const reply = ctx.db._tables.review_comments[1];
    expect(reply).toMatchObject({ parent_id: "rc_parent", pull_request_id: PR, ref: HEAD });
  });
});

describe("codeComments reads and writes", () => {
  const seeded = () => ({
    review_comments: [
      {
        _id: "rc_1", repository: "codecast-sh/codecast", file_path: "src/foo.ts", ref: HEAD,
        content: "mine", resolved: false, created_at: 1, author_user_id: USER, author_kind: "user",
      },
      {
        _id: "rc_2", repository: "codecast-sh/codecast", file_path: "src/foo.ts", ref: "other-sha",
        content: "on another commit", resolved: false, created_at: 2, author_user_id: USER, author_kind: "user",
      },
      {
        _id: "rc_3", repository: "codecast-sh/codecast", file_path: "src/foo.ts", ref: HEAD,
        content: "from github", resolved: false, created_at: 3, author_github_username: "samvit", author_kind: "github",
      },
    ],
  });

  test("listForFile answers for a file, and narrows to one ref when asked", async () => {
    const ctx = context(USER, seeded());
    const all = await (listForFile as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "src/foo.ts",
    });
    expect(all.map((c: any) => c._id)).toEqual(["rc_1", "rc_2", "rc_3"]);

    const atHead = await (listForFile as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      file_path: "src/foo.ts",
      ref: HEAD,
    });
    expect(atHead.map((c: any) => c._id)).toEqual(["rc_1", "rc_3"]);
  });

  test("a comment from GitHub is edited on GitHub, not here", async () => {
    const ctx = context(USER, seeded());
    await expect(
      (update as any)._handler(ctx, { comment_id: "rc_3", content: "no" }),
    ).rejects.toThrow("edit this comment on GitHub");
  });

  test("only the author may edit their own comment", async () => {
    const ctx = context(OTHER, seeded());
    await expect(
      (update as any)._handler(ctx, { comment_id: "rc_1", content: "no" }),
    ).rejects.toThrow("only the author");
  });

  test("anyone with access may mark a thread settled, and it says who", async () => {
    const ctx = context(OTHER, seeded());
    await (resolve as any)._handler(ctx, { comment_id: "rc_3" });
    const comment = ctx.db._tables.review_comments[2];
    expect(comment.resolved).toBe(true);
    expect(comment.resolved_by).toBe(OTHER);
    expect(comment.resolved_at).toBeGreaterThan(0);
  });
});

// ── Round four: mirroring a comment on a range of lines ──
//
// GitHub anchors a multi line review comment with start_line..line. Sending
// only `line` pins the comment to the last line of the range and silently drops
// what it was pointing at.

function mirrorContext(comment: Record<string, any>) {
  const sent: any[] = [];
  const recorded: any[] = [];
  const ctx = {
    async runQuery(ref: any, args: any) {
      if (getFunctionName(ref) === "githubApp:getCachedToken") return { token: "tok_123", expires_at: Date.now() + 3_600_000 };
      if (args.comment_id) return { _id: args.comment_id, content: "look at this block", file_path: "src/foo.ts", side: "RIGHT", ...comment };
      return { _id: PR, repository: "codecast-sh/codecast", number: 12, head_sha: HEAD };
    },
    async runMutation(_ref: any, args: any) { recorded.push(args); },
  } as any;
  return { ctx, sent, recorded };
}

async function withStubbedFetch<T>(sent: any[], fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, async json() { return { id: 999, html_url: "https://github.com/c/999" }; } } as any;
  }) as any;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

describe("mirrorToGitHub", () => {
  test("a range comment carries both ends", async () => {
    const { ctx, sent } = mirrorContext({ line_number: 10, line_end: 20 });
    const out = await withStubbedFetch<{ ok: boolean }>(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }),
    );

    expect(out.ok).toBe(true);
    expect(sent[0].url).toContain("/pulls/12/comments");
    expect(sent[0].body).toMatchObject({
      path: "src/foo.ts",
      start_line: 10,
      start_side: "RIGHT",
      line: 20,
      side: "RIGHT",
      commit_id: HEAD,
    });
  });

  test("a single line comment sends no range", async () => {
    const { ctx, sent } = mirrorContext({ line_number: 42 });
    await withStubbedFetch(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }),
    );

    expect(sent[0].body.line).toBe(42);
    expect(sent[0].body.start_line).toBeUndefined();
    expect(sent[0].body.start_side).toBeUndefined();
  });

  test("a range of one line is not a range", async () => {
    const { ctx, sent } = mirrorContext({ line_number: 42, line_end: 42 });
    await withStubbedFetch(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }),
    );

    expect(sent[0].body.line).toBe(42);
    expect(sent[0].body.start_line).toBeUndefined();
  });

  test("a comment with no line goes on the conversation", async () => {
    const { ctx, sent } = mirrorContext({ file_path: undefined, line_number: undefined });
    await withStubbedFetch(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }),
    );

    expect(sent[0].url).toContain("/issues/12/comments");
    expect(sent[0].body).toEqual({ body: "look at this block" });
  });

  test("the mirror posts a row on the page exactly when the echo search takes it for a page comment", async () => {
    for (const row of [{ file_path: "a.ts", line_number: undefined }, { file_path: undefined, line_number: undefined }, { file_path: "a.ts", line_number: 4 }]) {
      const { ctx, sent } = mirrorContext(row);
      await withStubbedFetch(sent, () => (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }));
      expect(sent[0].url.includes("/issues/12/comments")).toBe(goesOutAsPageComment(row as any, HEAD, null));
    }
    // A file without a line really does go out on the page.
    const { ctx, sent } = mirrorContext({ file_path: "a.ts", line_number: undefined });
    await withStubbedFetch(sent, () => (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }));
    expect(sent[0].url).toContain("/issues/12/comments");
  });

  test("the side the author chose is used for both ends", async () => {
    const { ctx, sent } = mirrorContext({ line_number: 10, line_end: 20, side: "LEFT" });
    await withStubbedFetch(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_1", pr_id: PR }),
    );

    expect(sent[0].body).toMatchObject({ side: "LEFT", start_side: "LEFT" });
  });
});

describe("repository case", () => {
  test("a comment created with capitals is stored under the canonical repository", async () => {
    const ctx = context(USER);
    await (create as any)._handler(ctx, {
      repository: "Codecast-SH/Codecast",
      ref: HEAD,
      file_path: "src/foo.ts",
      line_number: 1,
      content: "case",
      conversation_ref: "sess-1",
    });
    expect(ctx.db._tables.review_comments[0].repository).toBe("codecast-sh/codecast");
    expect(ctx.db._tables.review_comments[0].pull_request_id).toBe(PR);
  });

  test("listForFile finds canonical rows when asked with capitals", async () => {
    const ctx = context(USER, {
      review_comments: [{
        _id: "rc_1", team_id: TEAM, repository: "codecast-sh/codecast", file_path: "src/foo.ts", ref: HEAD,
        content: "x", user_id: USER, author_kind: "user", created_at: 1, updated_at: 1,
      }],
    });
    const rows = await (listForFile as any)._handler(ctx, { repository: "Codecast-SH/Codecast", file_path: "src/foo.ts" });
    expect(rows.map((r: any) => r._id)).toEqual(["rc_1"]);
  });
});

describe("codeComments.create fan-out", () => {
  const { buildCodeCommentPrompt } = require("./codeComments");
  const { sessionRefsIn } = require("./lib/mentionResolve");

  function mentionContext() {
    const ctx = context(USER, {
      users: [{ _id: USER, name: "Ashot", github_username: "ashot" }, { _id: OTHER, name: "Sam", github_username: "sam" }],
      commits: [{ _id: "c1", sha: HEAD, repository: "codecast-sh/codecast", message: "fix", timestamp: 1, conversation_id: CONV }],
      thread_reads: [],
      pending_messages: [],
    });
    const emitted: any[] = [];
    ctx.runMutation = async (_ref: any, args: any) => { emitted.push(args); return { notified: 1 }; };
    return { ctx, emitted };
  }

  test("a named teammate is notified on the commit and the thread files for everyone in it", async () => {
    const { ctx, emitted } = mentionContext();
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast",
      ref: HEAD,
      file_path: "src/foo.ts",
      line_number: 42,
      content: "@sam does this leak?",
      mirror: false,
    });
    const mention = emitted.find((e) => e.event_type === "mention");
    expect(mention).toMatchObject({
      entity_type: "code",
      entity_id: `codecast-sh/codecast@${HEAD}`,
      direct_recipient_id: OTHER,
      message: "Ashot mentioned you on foo.ts:42",
    });
    // The commit's own session belongs to the actor, so no second notice.
    expect(emitted.filter((e) => e.direct_recipient_id === USER)).toHaveLength(0);

    const rows = ctx.db._tables.thread_reads;
    const keys = rows.map((r: any) => `${r.user_id}:${r.kind}:${r.root_key}`).sort();
    expect(keys).toEqual([
      `${USER}:code:codecast-sh/codecast@${HEAD}#file:src/foo.ts:42`,
      `${OTHER}:code:codecast-sh/codecast@${HEAD}#file:src/foo.ts:42`,
    ]);
    const mine = rows.find((r: any) => r.user_id === USER);
    const theirs = rows.find((r: any) => r.user_id === OTHER);
    expect(mine.last_read_at).toBe(mine.last_activity_at);
    expect(theirs.last_read_at).toBe(0);
    expect(theirs).toMatchObject({ repository: "codecast-sh/codecast", ref: HEAD, file_path: "src/foo.ts", line_number: 42, team_id: TEAM });
  });

  test("a reply reaches the comment it answers", async () => {
    const { ctx, emitted } = mentionContext();
    const other = context(OTHER, {
      users: ctx.db._tables.users, review_comments: ctx.db._tables.review_comments,
      thread_reads: ctx.db._tables.thread_reads, commits: ctx.db._tables.commits,
    });
    other.runMutation = ctx.runMutation;
    const root = await (create as any)._handler(other, {
      repository: "codecast-sh/codecast", ref: HEAD, content: "ship it?", mirror: false,
    });
    await (create as any)._handler(ctx, {
      repository: "codecast-sh/codecast", ref: HEAD, content: "yes", parent_id: root.comment_id, mirror: false,
    });
    const reply = emitted.find((e) => e.event_type === "comment_reply");
    expect(reply).toMatchObject({ direct_recipient_id: OTHER, entity_id: `codecast-sh/codecast@${HEAD}` });
  });

  test("a session mention is found in the ref grammar and briefed with the place and the words", () => {
    expect(sessionRefsIn("ask @[Git backend jx7c6zk] and @[Roadmap ct-4102] plus @sam")).toEqual(["jx7c6zk"]);
    const prompt = buildCodeCommentPrompt({
      actorName: "Ashot", repository: "codecast-sh/codecast", ref: HEAD,
      filePath: "src/foo.ts", lineNumber: 42, lineEnd: 44, content: "does this leak?\nsee the catch",
      url: "https://codecast.sh/commit/codecast-sh/codecast/" + HEAD, isReply: false,
    });
    expect(prompt).toContain("Ashot mentioned you in a code comment on codecast-sh/codecast@abcdef1, at src/foo.ts:42-44.");
    expect(prompt).toContain("> does this leak?\n> see the catch");
    expect(prompt).toContain("The thread: https://codecast.sh/commit/");
  });
});


// ── The GitHub side of a change made here ──
//
// A comment that reached GitHub keeps matching it: a reply threads under its
// parent, an edit and a delete follow, and settling a thread settles it there.

function mirroredRow(overrides: Record<string, any> = {}) {
  return {
    _id: "rc_1", pull_request_id: PR, repository: "codecast-sh/codecast", ref: HEAD,
    file_path: "src/foo.ts", line_number: 42, side: "RIGHT", content: "first",
    author_user_id: USER, author_kind: "user", codecast_origin: true,
    github_comment_id: 501, resolved: false, created_at: 1, updated_at: 1,
    ...overrides,
  };
}

describe("mirroring what changes here", () => {
  test("an edit of a mirrored comment queues the edit mirror", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow()] });
    await (update as any)._handler(ctx, { comment_id: "rc_1", content: "second" });
    expect(ctx._scheduled.map((s: any) => s.args)).toEqual([{ comment_id: "rc_1" }]);
  });

  test("an edit of a comment GitHub never saw queues nothing", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow({ github_comment_id: undefined })] });
    await (update as any)._handler(ctx, { comment_id: "rc_1", content: "second" });
    expect(ctx._scheduled).toEqual([]);
  });

  test("a delete queues the delete mirror with everything the action needs", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow()] });
    await (remove as any)._handler(ctx, { comment_id: "rc_1" });
    expect(ctx.db._deleted).toEqual(["rc_1"]);
    expect(ctx._scheduled[0].args).toEqual({ pr_id: PR, github_comment_id: 501, file_path: "src/foo.ts", user_id: USER });
  });

  test("a comment written on GitHub is deleted on GitHub, not here", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow({ author_kind: "github", author_user_id: undefined, author_github_username: "sam" })] });
    await expect((remove as any)._handler(ctx, { comment_id: "rc_1" })).rejects.toThrow(/on GitHub/);
    expect(ctx.db._deleted).toEqual([]);
  });

  test("resolving one comment settles its whole thread here and queues one thread mirror", async () => {
    const ctx = context(USER, {
      review_comments: [
        mirroredRow(),
        mirroredRow({ _id: "rc_2", parent_id: "rc_1", github_comment_id: 502, content: "reply" }),
        mirroredRow({ _id: "rc_3", line_number: 99, github_comment_id: 503, content: "elsewhere" }),
      ],
    });
    await (resolve as any)._handler(ctx, { comment_id: "rc_2" });
    const resolvedIds = ctx.db._patched.filter((p: any) => p.patch.resolved === true).map((p: any) => p._id).sort();
    expect(resolvedIds).toEqual(["rc_1", "rc_2"]);
    expect(ctx._scheduled.map((s: any) => s.args)).toEqual([{ comment_id: "rc_2", resolved: true, user_id: USER }]);
  });

  test("unresolving reopens the thread and mirrors that too", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow({ resolved: true, resolved_at: 5 })] });
    await (unresolve as any)._handler(ctx, { comment_id: "rc_1" });
    expect(ctx.db._patched[0].patch).toMatchObject({ resolved: false, resolved_at: undefined });
    expect(ctx._scheduled[0].args).toEqual({ comment_id: "rc_1", resolved: false, user_id: USER });
  });

  test("a conversation comment resolves here only, since GitHub has no thread for it", async () => {
    const ctx = context(USER, { review_comments: [mirroredRow({ file_path: undefined, line_number: undefined })] });
    await (resolve as any)._handler(ctx, { comment_id: "rc_1" });
    expect(ctx.db._patched[0].patch.resolved).toBe(true);
    expect(ctx._scheduled).toEqual([]);
  });
});

describe("mirroring a reply", () => {
  function replyContext(parent: Record<string, any> | null) {
    const sent: any[] = [];
    const recorded: any[] = [];
    const scheduled: any[] = [];
    const ctx = {
      async runQuery(ref: any, args: any) {
        if (getFunctionName(ref) === "githubApp:getCachedToken") return { token: "tok_123", expires_at: Date.now() + 3_600_000 };
        if (args.comment_id === "rc_2") {
          return { _id: "rc_2", parent_id: "rc_1", content: "agreed", file_path: "src/foo.ts", line_number: 42, side: "RIGHT" };
        }
        if (args.comment_id === "rc_1") return parent;
        return { _id: PR, repository: "codecast-sh/codecast", number: 12, head_sha: HEAD };
      },
      async runMutation(_ref: any, args: any) { recorded.push(args); },
      scheduler: { async runAfter(delay: number, _ref: any, args: any) { scheduled.push({ delay, args }); } },
    } as any;
    return { ctx, sent, recorded, scheduled };
  }

  test("a reply to a mirrored review comment threads under it on GitHub", async () => {
    const { ctx, sent, recorded } = replyContext({ _id: "rc_1", github_comment_id: 501, file_path: "src/foo.ts", github_thread_id: "T_1" });
    const out = await withStubbedFetch<{ ok: boolean }>(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_2", pr_id: PR }),
    );
    expect(out.ok).toBe(true);
    expect(sent[0].url).toContain("/pulls/12/comments/501/replies");
    expect(sent[0].body).toEqual({ body: "agreed" });
    expect(recorded[0]).toMatchObject({ github_in_reply_to_id: 501, github_thread_id: "T_1" });
  });

  test("a reply whose parent has not reached GitHub waits, then goes out on its own", async () => {
    const { ctx, sent, scheduled } = replyContext({ _id: "rc_1", file_path: "src/foo.ts" });
    const waited = await withStubbedFetch<{ ok: boolean; reason?: string }>(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_2", pr_id: PR }),
    );
    expect(waited).toEqual({ ok: false, reason: "parent_pending" });
    expect(scheduled[0].args).toEqual({ comment_id: "rc_2", pr_id: PR, attempt: 1 });
    expect(sent).toEqual([]);

    const gaveUp = await withStubbedFetch<{ ok: boolean }>(sent, () =>
      (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_2", pr_id: PR, attempt: 5 }),
    );
    expect(gaveUp.ok).toBe(true);
    expect(sent[0].url).toContain("/pulls/12/comments");
    expect(sent[0].url).not.toContain("/replies");
  });

  test("a reply on the conversation is another conversation comment", async () => {
    const { ctx, sent } = replyContext({ _id: "rc_1", github_comment_id: 700 });
    ctx.runQuery = async (ref: any, args: any) => {
      if (getFunctionName(ref) === "githubApp:getCachedToken") return { token: "tok_123", expires_at: Date.now() + 3_600_000 };
      if (args.comment_id === "rc_2") return { _id: "rc_2", parent_id: "rc_1", content: "agreed" };
      if (args.comment_id === "rc_1") return { _id: "rc_1", github_comment_id: 700 };
      return { _id: PR, repository: "codecast-sh/codecast", number: 12, head_sha: HEAD };
    };
    await withStubbedFetch(sent, () => (mirrorToGitHub as any)._handler(ctx, { comment_id: "rc_2", pr_id: PR }));
    expect(sent[0].url).toContain("/issues/12/comments");
  });
});

describe("handedOffAndResolved", () => {
  const author = "u_author" as any;
  const base = { resolved: true, resolved_at: 200, sent_at: 100, author_user_id: author };
  test("the author resolving after the hand-off takes the note out of the review", () => {
    expect(handedOffAndResolved({ ...base, resolved_by: author })).toBe(true);
  });
  test("a note a teammate's line resolve stamped stays in its author's review", () => {
    expect(handedOffAndResolved({ ...base, resolved_by: "u_teammate" as any })).toBe(false);
  });
  test("a resolved note that was never sent stays in the review", () => {
    expect(handedOffAndResolved({ ...base, sent_at: undefined, resolved_by: author })).toBe(false);
  });
  test("resolved before it was sent stays in the review", () => {
    expect(handedOffAndResolved({ ...base, resolved_at: 50, resolved_by: author })).toBe(false);
  });
});
