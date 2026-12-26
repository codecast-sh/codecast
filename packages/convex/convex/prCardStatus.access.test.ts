// Who may read a session's pull request card (lib/prCardStatus, prShepherd.refreshConversationPrStatus): the card is one stored
// value, so it holds only what every reader of the session can open. A team's session shows that team's pull requests;
// a session private to its owner shows the owner everything; a share link shows none of it.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { conversationForAccess } from "./conversations";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { refreshConversationPrStatus } from "./prShepherd";

/** The card is drawn again by a scheduled mutation: let it start, then wait for it. */
const settle = async (t: { finishInProgressScheduledFunctions: () => Promise<void> }) => {
  await new Promise((done) => setTimeout(done, 20));
  await t.finishInProgressScheduledFunctions();
};

async function setup(conversation: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const [one, two] = [await ctx.db.insert("teams", { name: "One", created_at: now, invite_code: "one" } as any), await ctx.db.insert("teams", { name: "Two", created_at: now, invite_code: "two" } as any)];
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    for (const team of [one, two]) await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "member", joined_at: now, visibility: "full" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: owner, team_id: one, agent_type: "claude_code", session_id: "s-1", short_id: "jx7aaaa", title: "Work", started_at: now, updated_at: now,
      message_count: 3, is_private: false, status: "active", project_path: "/repo", ...conversation,
    } as any);
    const pr = (team: any, number: number, title: string) => ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1000 + number, repository: `acme/repo${team === one ? "" : "-secret"}`, number, title, body: "", state: "open",
      author_github_username: "owner", linked_session_ids: [], created_at: number, updated_at: number, shepherd_conversation_id: conv, shepherd_enabled: true,
    } as any);
    await pr(one, 1, "Visible to team one");
    await pr(two, 2, "Only for team two");
    return { conv, one, two };
  });
  const card = () => t.run(async (ctx) => (await ctx.db.get(ids.conv))!.pr_status as any);
  const refresh = () => t.run(async (ctx) => refreshConversationPrStatus(ctx as any, ids.conv));
  return { t, ids, card, refresh };
}

describe("the card of a session", () => {
  test("a team's session shows that team's pull requests only, the one that leads the card too", async () => {
    const s = await setup();
    await s.refresh();
    const card = await s.card();
    // The newest by update is the team two's, and it is not the card's own: its repository and title are nobody here's to read.
    expect(card).toMatchObject({ number: 1, title: "Visible to team one" });
    expect(JSON.stringify(card)).not.toContain("secret");
    expect(card.others).toBeUndefined();
  });

  test("a session private to its owner shows the owner everything", async () => {
    const s = await setup({ is_private: true });
    await s.refresh();
    const card = await s.card();
    expect([card.number, ...(card.others ?? []).map((o: any) => o.number)].sort()).toEqual([1, 2]);
  });

  test("a session that becomes team visible later narrows its stored card, and widens it again when made private", async () => {
    const s = await setup({ is_private: true });
    await s.refresh();
    expect(JSON.stringify(await s.card())).toContain("secret");
    await s.t.run(async (ctx) => patchConversationVisibility(ctx as any, (await ctx.db.get(s.ids.conv))!, { is_private: false }));
    await settle(s.t);
    expect(JSON.stringify(await s.card())).not.toContain("secret");
    await s.t.run(async (ctx) => patchConversationVisibility(ctx as any, (await ctx.db.get(s.ids.conv))!, { is_private: true }));
    await settle(s.t);
    expect(JSON.stringify(await s.card())).toContain("secret");
  });

  test("a share link's viewer gets no card, so never more than a teammate", async () => {
    const s = await setup({ is_private: true, share_token: "tok" });
    await s.refresh();
    const stored = await s.t.run(async (ctx) => (await ctx.db.get(s.ids.conv))!);
    expect(stored.pr_status).toBeTruthy();
    expect(conversationForAccess(stored as any, "shared", null)).not.toHaveProperty("pr_status");
  });
});
