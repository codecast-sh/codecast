// What a stranger reads never names a person by their address, or by the part
// before the @. Every public query below runs signed out, once for a person
// with no display name and no GitHub username (the neutral word, and neither
// the address nor its local part anywhere in the JSON), and once for a person
// with a display name.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { brandArtifactHtml } from "./artifactPages";
import { editorPage } from "./artifactEditorPage";
import { publicPersonLabel as personLabel } from "./lib/personLabel";
import { publicPersonLabel, publicPersonName } from "./lib/conversationBasics";

setDefaultTimeout(120_000);

// Share links are random; build them at run time so no token-shaped literal sits in the file.
const token = (n: number) => `${"5f0e4a52-6c0d-4d1c"}-8a55-${String(n).padStart(12, "0")}`;

const EMAIL = "nora.keen@example.com";
const LOCAL = "nora.keen";
const NEUTRAL = "A teammate";
const SHARE = token(273);
const SHARE_FORK = token(546);
const MSG_SHARE = token(819);
const DOC_SHARE = token(1092);
const PLAN_SHARE = token(1365);
const TASK_SHARE = token(1638);

/** The response as a stranger gets it: if either form of the address is in this string, it leaked. */
function leaks(value: unknown): boolean {
  const json = JSON.stringify(value) ?? "";
  return json.includes(EMAIL) || json.includes(LOCAL);
}

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    // No display name and no GitHub username: only an address to go by.
    const nora = await ctx.db.insert("users", { email: EMAIL } as any);
    const dana = await ctx.db.insert("users", { name: "Dana Reyes", email: "dana.reyes@example.com" } as any);
    const base = { agent_type: "claude_code", started_at: now, updated_at: now, message_count: 2, status: "active" } as const;
    const parent = await ctx.db.insert("conversations", {
      ...base, user_id: nora, session_id: crypto.randomUUID(), title: "Parent", is_private: true, share_token: SHARE,
    } as any);
    const fork = await ctx.db.insert("conversations", {
      ...base, user_id: nora, session_id: crypto.randomUUID(), title: "Fork", is_private: true, share_token: SHARE_FORK, forked_from: parent,
    } as any);
    const danaConv = await ctx.db.insert("conversations", {
      ...base, user_id: dana, session_id: crypto.randomUUID(), title: "Dana's", is_private: true, share_token: crypto.randomUUID(),
    } as any);
    const first = await ctx.db.insert("messages", { conversation_id: parent, role: "user", content: "hello", timestamp: now } as any);
    // A turn a person without a name typed into somebody else's session.
    await ctx.db.insert("messages", { conversation_id: danaConv, role: "user", content: "from nora", timestamp: now, from_user_id: nora } as any);
    await ctx.db.insert("message_shares", { share_token: MSG_SHARE, message_id: first, user_id: nora, created_at: now } as any);
    await ctx.db.insert("public_conversations", {
      conversation_id: parent, user_id: nora, title: "Open", preview_text: "p", agent_type: "claude_code", message_count: 2, created_at: now, view_count: 1,
    } as any);
    await ctx.db.insert("public_conversations", {
      conversation_id: danaConv, user_id: dana, title: "Open too", preview_text: "p", agent_type: "claude_code", message_count: 2, created_at: now - 1, view_count: 1,
    } as any);
    return { nora, dana, parent, fork, danaConv };
  });
  return { t, ...ids };
}

describe("public conversation views", () => {
  test("the public directory names a person with no name by the neutral word", async () => {
    const { t } = await world();
    const rows = await t.query(api.conversations.listPublicConversations, {});
    expect(rows.map((r: any) => r.author_name).sort()).toEqual([NEUTRAL, "Dana Reyes"]);
    expect(leaks(rows)).toBe(false);
  });

  test("a share link's conversation, its sender names, its fork parent and its unfurl carry no address", async () => {
    const { t, parent, fork, danaConv } = await world();
    const meta = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(fork), share_token: SHARE_FORK });
    expect(meta?.user?.name).toBe(NEUTRAL);
    expect(meta?.forked_from_details?.username).toBe(NEUTRAL);
    expect(leaks(meta)).toBe(false);

    const own = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(parent), share_token: SHARE });
    expect(own?.user?.name).toBe(NEUTRAL);
    expect(leaks(own)).toBe(false);

    const dana = await t.query(api.conversations.getAllMessages, { conversation_id: danaConv, share_token: (await t.run((c) => c.db.get(danaConv)))!.share_token });
    expect(JSON.stringify(dana)).toContain(`"sender_name":"${NEUTRAL}"`);
    expect(leaks(dana)).toBe(false);

    const unfurl = await t.query(api.conversations.getSharedConversationMeta, { share_token: SHARE });
    expect(leaks(unfurl)).toBe(false);
  });

  test("a person with a display name is named by it", async () => {
    const { t, danaConv } = await world();
    const link = (await t.run((c) => c.db.get(danaConv)))!.share_token!;
    const meta = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(danaConv), share_token: link });
    expect(meta?.user?.name).toBe("Dana Reyes");
    expect(JSON.stringify(meta)).not.toContain("dana.reyes");
  });

  test("a shared message and its unfurl name the author without the address", async () => {
    const { t } = await world();
    const shared = await t.query(api.messages.getSharedMessage, { share_token: MSG_SHARE });
    expect(shared?.user?.name).toBe(NEUTRAL);
    expect(leaks(shared)).toBe(false);
    expect(leaks(await t.query(api.messages.getSharedMessageMeta, { share_token: MSG_SHARE }))).toBe(false);
  });
});

describe("public object views", () => {
  test("a shared doc and plan carry the neutral name and no stored address in their logs", async () => {
    const { t, nora, dana } = await world();
    const now = Date.now();
    await t.run(async (ctx) => {
      await ctx.db.insert("docs", {
        user_id: nora, title: "Notes", content: "# Notes", doc_type: "note", source: "human", share_token: DOC_SHARE, created_at: now, updated_at: now,
        entries: [{ type: "note", timestamp: now, content: "ok", author: EMAIL }, { type: "note", timestamp: now + 1, content: "hi", author: "Dana Reyes" }],
      } as any);
      await ctx.db.insert("plans", {
        user_id: nora, short_id: "pl-1", title: "Plan", status: "active", source: "human", share_token: PLAN_SHARE, created_at: now, updated_at: now,
        entries: [{ type: "note", timestamp: now, content: "ok", author: EMAIL }],
      } as any);
      await ctx.db.insert("docs", {
        user_id: dana, title: "Dana notes", content: "x", doc_type: "note", source: "human", share_token: token(1911), created_at: now, updated_at: now,
      } as any);
    });
    const doc = await t.query(api.docs.getShared, { share_token: DOC_SHARE });
    expect(doc?.user?.name).toBe(NEUTRAL);
    expect(doc?.entries?.map((e: any) => e.author)).toEqual([NEUTRAL, "Dana Reyes"]);
    expect(leaks(doc)).toBe(false);
    const plan = await t.query(api.plans.getShared, { share_token: PLAN_SHARE });
    expect(plan?.user?.name).toBe(NEUTRAL);
    expect(plan?.comments.map((e: any) => e.author)).toEqual([NEUTRAL]);
    expect(leaks(plan)).toBe(false);
    const named = await t.query(api.docs.getShared, { share_token: token(1911) });
    expect(named?.user?.name).toBe("Dana Reyes");
  });

  test("a shared task names its author and its commenters without the address", async () => {
    const { t, nora, dana } = await world();
    const now = Date.now();
    const task = await t.run(async (ctx) => {
      const id = await ctx.db.insert("tasks", {
        user_id: nora, short_id: "ct-1", title: "Task", task_type: "task", priority: "medium", source: "human", status: "open",
        share_token: TASK_SHARE, created_at: now, updated_at: now,
      } as any);
      // What the team name wrote: the full address, stamped when there was no name to use.
      await ctx.db.insert("task_comments", { task_id: id, author: EMAIL, author_user_id: nora, text: "a", comment_type: "note", created_at: now } as any);
      await ctx.db.insert("task_comments", { task_id: id, author: EMAIL, text: "b", comment_type: "note", created_at: now + 1 } as any);
      await ctx.db.insert("task_comments", { task_id: id, author: LOCAL, author_user_id: dana, text: "c", comment_type: "note", created_at: now + 2 } as any);
      return id;
    });
    const shared = await t.query(api.publicShare.getSharedTask, { share_token: TASK_SHARE });
    expect(task).toBeTruthy();
    expect(shared?.user?.name).toBe(NEUTRAL);
    expect(shared?.comments.map((c: any) => c.author)).toEqual([NEUTRAL, NEUTRAL, "Dana Reyes"]);
    expect(leaks(shared)).toBe(false);
  });

  test("a shared project and its owner read as the neutral name", async () => {
    const { t, nora } = await world();
    const now = Date.now();
    const shareToken = token(2184);
    await t.run((ctx) => ctx.db.insert("projects", { user_id: nora, title: "P", status: "active", share_token: shareToken, created_at: now, updated_at: now } as any));
    const shared = await t.query(api.publicShare.getSharedProject, { share_token: shareToken });
    expect(shared?.user?.name).toBe(NEUTRAL);
    expect(leaks(shared)).toBe(false);
  });
});

describe("published pages", () => {
  test("a verified commenter is named from their account, whatever name the row was stamped with", async () => {
    const { t, nora, dana } = await world();
    const now = Date.now();
    await t.run(async (ctx) => {
      const storage_id = await ctx.storage.store(new Blob(["<h1>x</h1>"]));
      const artifact = await ctx.db.insert("artifacts", {
        slug: "open-page", user_id: nora, title: "Page", storage_id, size: 10, version: 1, created_at: now, updated_at: now,
      } as any);
      const row = { artifact_id: artifact, batch_id: "b", text: "hi", version: 1, status: "open", delivered: false, created_at: now };
      // Older rows were stamped with the part before the @.
      await ctx.db.insert("artifact_comments", { ...row, author_name: LOCAL, author_email: EMAIL, author_user_id: nora } as any);
      await ctx.db.insert("artifact_comments", { ...row, author_name: "dana.reyes", author_user_id: dana, created_at: now + 1 } as any);
      await ctx.db.insert("artifact_comments", { ...row, author_name: "A guest", created_at: now + 2 } as any);
    });
    const page = await t.query(internal.artifacts.bySlug, { slug: "open-page" });
    expect(page?.author_name).toBeNull();
    expect(page?.open_comments.map((c: any) => c.author_name)).toEqual([NEUTRAL, "Dana Reyes", "A guest"]);
    expect(leaks(page?.open_comments)).toBe(false);
    expect(page?.open_comments.every((c: any) => !("author_email" in c))).toBe(true);
  });
});

describe("published page data", () => {
  test("a chart by person names a person with no name by the neutral word and a short id tail", async () => {
    const { t, nora } = await world();
    const now = Date.now();
    await t.run((ctx) =>
      ctx.db.insert("session_starts", { conversation_id: undefined as any, user_id: nora, agent_type: "codex", started_at: now - 1000, subagent: false } as any),
    );
    const page = await t.query(internal.pageData.readPage, {
      owner: nora, workspace: `user:${nora}`, reader: "sessions", args_json: JSON.stringify({ days: 1, group_by: "person", subagents: false }), cursor: null, now,
    });
    // The tail keeps two nameless people apart on a chart without saying who they are.
    expect(page.items.map((i: unknown[]) => i[1])).toEqual([`${NEUTRAL} ${String(nora).slice(-6)}`]);
    expect(leaks(page)).toBe(false);
  });
});

describe("published page scripts", () => {
  test("the comment bar and the editor never derive a name from an address", () => {
    const bar = brandArtifactHtml("<p>x</p>", {
      title: "T", updatedAt: 1, shareUrl: "https://x.test/a", version: 1, currentVersion: 1,
      metaUrl: "https://x.test/a?meta=1", apiBase: "https://x.test", slug: "s", commentsEnabled: true,
    } as any);
    const editor = editorPage({ slug: "s", title: "T", kind: "html", source: "<p/>", version: 1, apiBase: "https://x.test", shareUrl: "https://x.test/a", pictureBase: "https://x.test/a/", gateQuery: "" });
    for (const html of [bar, editor]) {
      expect(html.length).toBeGreaterThan(1000);
      expect(html).not.toContain('split("@")');
    }
  });
});

describe("the neutral name", () => {
  test("conversationBasics and personLabel name a person the same way", () => {
    const people = [null, {}, { email: EMAIL }, { name: "  " }, { name: " Dana Reyes " }, { github_username: "dreyes" }, { name: "Dana", github_username: "dreyes", email: EMAIL }];
    for (const u of people) {
      expect(publicPersonLabel(u)).toBe(personLabel(u));
      expect(publicPersonName(u) ?? NEUTRAL).toBe(personLabel(u));
    }
    expect(publicPersonLabel({ email: EMAIL })).toBe(NEUTRAL);
    expect(publicPersonLabel({ github_username: "dreyes", email: EMAIL })).toBe("dreyes");
  });
});
