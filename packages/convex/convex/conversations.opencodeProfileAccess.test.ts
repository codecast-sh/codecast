// opencode_profile and opencode_profile_model name an OpenCode profile on the
// owner's machine. Only the owner reads them, never a teammate or a share link.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { conversationForAccess } from "./conversations";
import { buildCargo, projectAction } from "./syncLog";
import { INBOX_OWNER_ROW_FIELDS } from "@codecast/shared/contracts";
import { SHARE_LINK_CONVERSATION_FIELDS } from "./lib/shareLinkFields";
import { collectInboxSessionsByIds, _resetChildAuqProbeCacheForTests } from "./conversations";
import { NOW, EPOCH, H, conv as inboxConv, db as inboxDb } from "./conversations.projection.testkit";

setDefaultTimeout(120_000);

const PROFILE = { opencode_profile: "go", opencode_profile_model: "opencode-go/kimi-k2.6" };

describe("conversationForAccess", () => {
  const conversation = { _id: "c", user_id: "owner1", title: "x", ...PROFILE };

  test("the owner keeps the profile", () => {
    expect(conversationForAccess(conversation, "owner", conversation.user_id)).toMatchObject(PROFILE);
  });

  test("a teammate, a summary viewer and a share link never get it", () => {
    for (const access of ["team", "summary", "shared"] as const) {
      const seen = conversationForAccess(conversation, access, conversation.user_id) as Record<string, unknown>;
      expect(seen).not.toHaveProperty("opencode_profile");
      expect(seen).not.toHaveProperty("opencode_profile_model");
      expect(seen.title).toBe("x");
    }
  });
});

async function teamSession() {
  const t = convexTest(schema, allModules);
  const { owner, other, conv } = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Ann", email: "ann@x.dev" } as any);
    const other = await ctx.db.insert("users", { name: "Bo", email: "bo@x.dev" } as any);
    const team = await ctx.db.insert("teams", { name: "Co", created_at: 1 } as any);
    for (const user of [owner, other]) await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "member", visibility: "full", joined_at: 1 } as any);
    await ctx.db.patch(owner, { team_id: team } as any);
    await ctx.db.patch(other, { team_id: team, active_team_id: team } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: owner, agent_type: "opencode", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
      message_count: 0, status: "active", team_id: team, is_private: false, team_visibility: "full", ...PROFILE,
    } as any);
    return { owner, other, conv };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, as, owner, other, conv };
}

describe("getConversationWithMeta", () => {
  test("a teammate who can open a profile session gets neither field, and the owner still does", async () => {
    const { as, owner, other, conv } = await teamSession();
    const mate = await as(other).query(api.conversations.getConversationWithMeta, { conversation_id: conv });
    expect(mate?.access_level).toBe("team");
    expect(mate).not.toHaveProperty("opencode_profile");
    expect(mate).not.toHaveProperty("opencode_profile_model");
    const mine = await as(owner).query(api.conversations.getConversationWithMeta, { conversation_id: conv });
    expect(mine?.access_level).toBe("owner");
    expect(mine).toMatchObject(PROFILE);
  });
});

describe("getProjectInfo", () => {
  test("a teammate gets neither profile field, and the owner gets both", async () => {
    const { t, as, owner, other, conv } = await teamSession();
    const mate = await as(other).query(api.conversations.getProjectInfo, { conversation_id: conv });
    expect(mate).not.toBeNull();
    expect(mate).not.toHaveProperty("opencode_profile");
    expect(mate).not.toHaveProperty("opencode_profile_model");
    expect(await as(owner).query(api.conversations.getProjectInfo, { conversation_id: conv })).toMatchObject(PROFILE);
    void t;
  });
});

describe("the sync log's projection of a profile conversation", () => {
  // The row a write leaves in the log: the owner's stamp, and the team's grant that fans it to teammates.
  const logged = (full: boolean, extra: Record<string, unknown> = {}) => ({
    position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert",
    access_owner: "owner", access_grants: ["team:t1"],
    ...(full ? { full: true } : {}), ...extra,
  });
  const insert = (): any => ({ ...logged(true), patch: buildCargo("conversations", { _id: "c1", title: "x", user_id: "owner", ...PROFILE }, { full: true }).patch });
  const mate = { userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) };
  const mine = { userId: "owner", heldKeys: new Set(["user:owner"]) };

  test("a teammate's insert carries neither field, and the owner's carries both", () => {
    const seen = projectAction(insert(), mate);
    expect(seen.patch).toMatchObject({ title: "x" });
    expect(seen.patch).not.toHaveProperty("opencode_profile");
    expect(seen.patch).not.toHaveProperty("opencode_profile_model");
    expect(projectAction(insert(), mine).patch).toMatchObject(PROFILE);
  });

  test("a teammate's replace and unset entries name neither field either", () => {
    const row = { ...logged(false), patch: { title: "y", ...PROFILE }, unset: ["opencode_profile", "draft_message"] };
    const seen = projectAction(row, mate);
    expect(seen.patch).toEqual({ title: "y" });
    expect(seen.unset).toEqual(["draft_message"]);
    const own = projectAction(row, mine);
    expect(own.patch).toMatchObject(PROFILE);
    expect(own.unset).toEqual(["opencode_profile", "draft_message"]);
  });

  test("a caller the projection cannot name gets neither field", () => {
    expect(projectAction(insert(), undefined).patch).not.toHaveProperty("opencode_profile");
  });

  test("other tables keep their fields for everyone", () => {
    const row = { ...logged(true), entity_type: "tasks", patch: { opencode_profile: "kept" } };
    expect(projectAction(row, mate).patch).toEqual({ opencode_profile: "kept" });
  });
});

describe("the owner-only field lists", () => {
  test("the inbox and cargo lists name both fields beside the Claude and Codex ones", () => {
    for (const key of ["claude_profile", "claude_profile_model", "codex_profile", "codex_profile_model", "opencode_profile", "opencode_profile_model"]) {
      expect(INBOX_OWNER_ROW_FIELDS as readonly string[]).toContain(key);
    }
  });
});

describe("a share link", () => {
  test("never names the profile, and the shared view hides both fields", () => {
    expect(SHARE_LINK_CONVERSATION_FIELDS as readonly string[]).not.toContain("opencode_profile");
    expect(SHARE_LINK_CONVERSATION_FIELDS as readonly string[]).not.toContain("opencode_profile_model");
  });
});

describe("inbox row opencode profile", () => {
  const OWNER = "users_owner";
  const TEAMMATE = "users_mate";
  let nowSpy: ReturnType<typeof spyOn>;
  beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); _resetChildAuqProbeCacheForTests(); });
  afterEach(() => nowSpy.mockRestore());

  function world() {
    return inboxDb({
      users: [{ _id: OWNER, name: "Owner", email: "o@example.com" }, { _id: TEAMMATE, name: "Mate", email: "m@example.com" }],
      conversations: [
        inboxConv("p", { user_id: OWNER, agent_type: "opencode", ...PROFILE }),
        inboxConv("n", { user_id: OWNER, agent_type: "opencode" }),
      ],
      // The teammate is an owner of both sessions (an assignment), so their inbox lists them.
      session_owners: ["p", "n"].map((id) => ({ _id: `so_${id}`, conversation_id: `conversations_${id}`, user_id: TEAMMATE, added_by: OWNER, added_at: EPOCH - H })),
    } as any);
  }
  const ids = ["conversations_p", "conversations_n"];

  test("the owner's row carries both fields and a plain session's row has neither key", async () => {
    const { sessions } = await collectInboxSessionsByIds({ db: world() }, OWNER as any, ids);
    const rows = new Map(sessions.map((s: any) => [String(s._id), s]));
    expect(rows.get("conversations_p")).toMatchObject(PROFILE);
    expect("opencode_profile" in rows.get("conversations_n")!).toBe(false);
    expect("opencode_profile_model" in rows.get("conversations_n")!).toBe(false);
  });

  test("a teammate's row for the same session carries neither field", async () => {
    const { sessions } = await collectInboxSessionsByIds({ db: world() }, TEAMMATE as any, ids);
    expect(sessions.length).toBe(2);
    for (const row of sessions) {
      expect("opencode_profile" in row).toBe(false);
      expect("opencode_profile_model" in row).toBe(false);
    }
  });
});
