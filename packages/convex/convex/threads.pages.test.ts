import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sendMessage } from "./chat";
import { addComment as addConversationComment } from "./comments";
import { webAddComment } from "./tasks";
import { deleteForWeb, submitComments } from "./artifacts";
import { backfillThreadReads } from "./threadReads";
import { markRead, unreadByWorkspace, unreadCount } from "./threads";
import { ALICE, BOB, CAROL, TEAM, CHANNEL, CONVERSATION, context, call, as, rows, rowOf, inbox } from "./testThreads";

// Every write stamps Date.now(); a monotonic clock keeps "after the mark"
// honest when two writes land inside one millisecond.
const realNow = Date.now;
let tick = 1_000_000;
beforeAll(() => { Date.now = () => ++tick; });
afterAll(() => { Date.now = realNow; });

// ── page kind: published page discussions (artifact_comments) ───────────────

const ARTIFACT = "artifacts_9" as any;

function pageSeed(extra: Record<string, any[]> = {}, page: Record<string, any> = {}) {
  return {
    artifacts: [{
      _id: ARTIFACT, slug: "weekly-report", title: "Weekly report", user_id: ALICE,
      storage_id: "storage-1", version: 1, size: 10, created_at: 1, updated_at: 1, ...page,
    }],
    artifact_comments: [],
    artifact_identities: [
      { _id: "ai-bob", token: "page-token-bob", artifact_id: ARTIFACT, user_id: BOB, created_at: 1 },
      { _id: "ai-carol", token: "page-token-carol", artifact_id: ARTIFACT, user_id: CAROL, created_at: 1 },
    ],
    ...extra,
  };
}

const submitPageComment = (ctx: any, o: { token?: string; name?: string; text: string }) =>
  call(submitComments, ctx, {
    slug: "weekly-report",
    author_name: o.name ?? "someone",
    version: 1,
    identity_token: o.token,
    comments: [{ text: o.text }],
  });

describe("page kind", () => {
  test("a signed-in comment files the page for owner and commenter; the commenter's copy is read", async () => {
    const ctx = await context(ALICE, pageSeed());
    await submitPageComment(ctx, { token: "page-token-bob", text: "chart looks off" });
    // Pages have no team: they land in the personal inbox scope.
    const alice = await inbox(ctx, {});
    expect(alice.entries.length).toBe(1);
    expect(alice.entries[0]).toMatchObject({
      _id: `page:${ARTIFACT}`,
      kind: "page",
      root_key: String(ARTIFACT),
      artifact_id: ARTIFACT,
      unread: 1,
    });
    expect(alice.entries[0].team_id).toBeUndefined();
    expect(alice.entries[0].last_reply).toMatchObject({ author_name: "Bob", preview: "chart looks off" });
    expect(alice.payload.pages[0]).toMatchObject({ _id: ARTIFACT, slug: "weekly-report", title: "Weekly report" });
    expect(alice.payload.pages[0].comments[0]).toMatchObject({ text: "chart looks off", author_user_id: BOB });
    // The payload never ships commenter emails, and never the artifact's keys.
    expect("author_email" in alice.payload.pages[0].comments[0]).toBe(false);
    expect("owner_key" in alice.payload.pages[0]).toBe(false);
    expect(await call(unreadCount, ctx, {})).toBe(1);
    expect((await inbox(as(ctx, BOB), {})).entries[0].unread).toBe(0);
  });

  test("an anonymous comment has no actor: everyone, owner included, sees it unread", async () => {
    const ctx = await context(ALICE, pageSeed());
    await submitPageComment(ctx, { token: "page-token-bob", text: "first" });
    await call(markRead, ctx, { kind: "page", root_key: String(ARTIFACT) });
    // The page is an opaque origin: an anonymous viewer carries no session.
    const anon = { ...ctx, auth: { async getUserIdentity() { return null; } } };
    await submitPageComment(anon, { name: "drive-by", text: "anonymous take" });
    // No account, no row: only Alice and Bob follow the page.
    expect(rows(ctx).filter((r) => r.kind === "page").map((r) => r.user_id).sort()).toEqual([ALICE, BOB].sort());
    const alice = await inbox(ctx, {});
    expect(alice.entries[0].unread).toBe(1);
    expect(alice.entries[0].last_reply).toMatchObject({ author_name: "drive-by", preview: "anonymous take" });
    expect(alice.entries[0].last_reply.user_id).toBeUndefined();
    // Bob wrote the first comment himself: only the anonymous one is news.
    expect((await inbox(as(ctx, BOB), {})).entries[0].unread).toBe(1);
  });

  test("access is owner or commenter: a mentioned teammate is filed but sees nothing until they comment", async () => {
    // Published from Alice's team session, so Bob and Carol are its teammates.
    const ctx = await context(ALICE, pageSeed({}, { session_conversation_id: CONVERSATION }));
    await submitPageComment(ctx, { token: "page-token-bob", text: "ping @carol" });
    // The mention filed Carol's row, but she has not commented: dropped.
    expect(rowOf(ctx, CAROL, "page")).toBeDefined();
    expect((await inbox(as(ctx, CAROL), {})).entries).toEqual([]);
    expect(await call(unreadCount, as(ctx, CAROL), {})).toBe(0);
    // Her first comment opens it.
    await submitPageComment(ctx, { token: "page-token-carol", text: "on it" });
    expect((await inbox(as(ctx, CAROL), {})).entries[0].unread).toBe(0);
    expect((await inbox(ctx, {})).entries[0].unread).toBe(2);
  });

  test("the page backfill seeds owner and verified commenters READ", async () => {
    const ctx = await context(ALICE, pageSeed({
      artifact_comments: [
        { _id: "ac-1", artifact_id: ARTIFACT, batch_id: "b1", author_name: "drive-by", text: "old", version: 1, status: "open", delivered: false, created_at: 100 },
        { _id: "ac-2", artifact_id: ARTIFACT, batch_id: "b2", author_name: "Bob", author_user_id: BOB, text: "older", version: 1, status: "open", delivered: false, created_at: 200 },
      ],
    }));
    expect(await call(backfillThreadReads, ctx, { kind: "page" })).toMatchObject({ scanned: 2, done: true });
    expect(rows(ctx).map((r) => r.user_id).sort()).toEqual([ALICE, BOB].sort());
    for (const r of rows(ctx)) {
      expect(r).toMatchObject({ kind: "page", root_key: String(ARTIFACT), artifact_id: ARTIFACT, last_activity_at: 200, last_read_at: 200 });
      expect(r.team_id).toBeUndefined();
    }
    expect(await call(unreadCount, ctx, {})).toBe(0);
    // Re-running changes nothing.
    const before = rows(ctx).length;
    await call(backfillThreadReads, ctx, { kind: "page" });
    expect(rows(ctx).length).toBe(before);
  });

  test("a signed-in web caller needs no identity token, and a client_id retry never double-posts", async () => {
    const ctx = await context(ALICE, pageSeed());
    const bob = as(ctx, BOB);
    const reply = (clientId: string) => call(submitComments, bob, {
      artifact_id: ARTIFACT,
      author_name: "",
      client_id: clientId,
      comments: [{ text: "from the web" }],
    });
    const first = await reply("cl-1");
    expect(first.count).toBe(1);
    // Session auth resolved Bob; version defaulted to the artifact's.
    expect(ctx.db._tables.artifact_comments[0]).toMatchObject({
      author_user_id: BOB, author_name: "Bob", client_id: "cl-1", version: 1,
    });
    // The outbox retries: same row back, no twin, no second touch.
    const retry = await reply("cl-1");
    expect(retry.ids).toEqual(first.ids);
    expect(ctx.db._tables.artifact_comments.length).toBe(1);
    expect((await inbox(ctx, {})).entries[0].unread).toBe(1);
  });

  test("deleting the page purges every follow of its discussion", async () => {
    const ctx = await context(ALICE, pageSeed());
    await submitPageComment(ctx, { token: "page-token-bob", text: "hello" });
    expect(rows(ctx).filter((r) => r.kind === "page").length).toBe(2);
    const withStorage = { ...ctx, storage: { async delete() {} } };
    expect(await call(deleteForWeb, withStorage, { slug: "weekly-report" })).toEqual({ ok: true });
    expect(rows(ctx).filter((r) => r.kind === "page")).toEqual([]);
  });
});

describe("unreadByWorkspace", () => {
  test("names the other workspaces with unread and leaves out the one on screen", async () => {
    const ctx = await context(ALICE);
    await call(webAddComment, as(ctx, BOB), { short_id: "ct-1", text: "which key?" });
    const teamCount = await call(unreadCount, ctx, { team_id: TEAM });
    expect(teamCount).toBeGreaterThan(0);
    // From Personal, the team's unread peeks through with the badge's own count.
    expect(await call(unreadByWorkspace, ctx, { active: "personal" })).toEqual([
      { team_id: String(TEAM), count: teamCount, newest_at: expect.any(Number) },
    ]);
    // On the team itself, nothing: its count belongs to unreadCount.
    expect(await call(unreadByWorkspace, ctx, { active: TEAM })).toEqual([]);
    expect(await call(unreadByWorkspace, await context(null), { active: "personal" })).toEqual([]);
  });

  test("counts a workspace's unread threads the way its Threads badge does", async () => {
    const ctx = await context(ALICE);
    const bob = as(ctx, BOB);
    await call(addConversationComment, bob, { conversation_id: CONVERSATION, content: "comment" });
    await call(webAddComment, bob, { short_id: "ct-1", text: "task" });
    const root = await call(sendMessage, ctx, { channel_id: CHANNEL, content: "root" });
    await call(sendMessage, bob, { channel_id: CHANNEL, content: "reply", thread_root_id: root.message_id });
    const unread = (await inbox(ctx, { team_id: TEAM })).entries.filter((e: any) => e.unread > 0).length;
    expect(unread).toBe(3);
    expect(await call(unreadByWorkspace, ctx, { active: "personal" })).toEqual([
      { team_id: String(TEAM), count: unread, newest_at: expect.any(Number) },
    ]);
  });

  test("a personal page thread counts under Personal, and under a team only when that team's people are in it", async () => {
    const SIDE = "team-side" as any;
    const ctx = await context(ALICE, pageSeed({
      teams: [
        { _id: TEAM, name: "Main", invite_code: "MAIN", created_at: 1, features: { chat: true } },
        { _id: SIDE, name: "Side", invite_code: "SIDE", created_at: 1 },
      ],
      team_memberships: [
        { _id: "m-alice", user_id: ALICE, team_id: TEAM, role: "member" },
        { _id: "m-bob", user_id: BOB, team_id: TEAM, role: "member" },
        { _id: "m-alice-side", user_id: ALICE, team_id: SIDE, role: "member" },
      ],
    }));
    await submitPageComment(ctx, { token: "page-token-bob", text: "chart looks off" });
    // Bob is in Main: Main's view carries the page into its own list and badge...
    expect(await call(unreadCount, ctx, { team_id: TEAM })).toBe(1);
    expect((await inbox(ctx, { team_id: TEAM })).entries.map((e: any) => e._id)).toEqual([`page:${ARTIFACT}`]);
    // ...so from there it is on screen, and Personal leaves it out.
    expect(await call(unreadByWorkspace, ctx, { active: TEAM })).toEqual([]);
    // Nobody from Side is in it: Side neither lists nor counts it, and its
    // switcher shows it waiting under Personal.
    expect(await call(unreadCount, ctx, { team_id: SIDE })).toBe(0);
    expect((await inbox(ctx, { team_id: SIDE })).entries).toEqual([]);
    expect(await call(unreadByWorkspace, ctx, { active: SIDE })).toEqual([
      { team_id: null, count: 1, newest_at: expect.any(Number) },
    ]);
    // From Personal it is home, and no team badge counts it.
    expect(await call(unreadByWorkspace, ctx, { active: "personal" })).toEqual([]);
    expect(await call(unreadCount, ctx, {})).toBe(1);
    // Every page entry names the teams whose views show it, so a cached row
    // filters the same way the server does.
    expect((await inbox(ctx, {})).entries[0].page_teams).toEqual([String(TEAM)]);
  });

  test("a page only anonymous readers commented on stays out of every team view", async () => {
    const ctx = await context(ALICE, pageSeed({
      team_memberships: [{ _id: "m-alice", user_id: ALICE, team_id: TEAM, role: "member" }],
    }));
    const anon = { ...ctx, auth: { async getUserIdentity() { return null; } } };
    await submitPageComment(anon, { name: "", text: "yeah i should arrive here" });
    expect((await inbox(ctx, {})).entries[0]).toMatchObject({ kind: "page", unread: 1, page_teams: [] });
    expect((await inbox(ctx, { team_id: TEAM })).entries).toEqual([]);
    expect(await call(unreadCount, ctx, { team_id: TEAM })).toBe(0);
  });
});
