// claude_profile and claude_profile_model name a provider profile on the
// owner's machine. Only the owner reads them, never a teammate or a share link.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { conversationForAccess } from "./conversations";
import { buildCargo, projectAction } from "./syncLog";

setDefaultTimeout(120_000);

const PROFILE = { claude_profile: "claude-go", claude_profile_model: "glm-5.4" };
// The account a session runs on is named for the login's address, so it goes the same way.
const ACCOUNT = { cc_account: "ann.lee", codex_account: "ann.lee" };

describe("conversationForAccess", () => {
  const conversation = { _id: "c", user_id: "owner1", title: "x", ...PROFILE };

  test("the owner keeps the profile", () => {
    expect(conversationForAccess(conversation, "owner", conversation.user_id)).toMatchObject(PROFILE);
  });

  test("a teammate, a summary viewer and a share link never get it", () => {
    for (const access of ["team", "summary", "shared"] as const) {
      const seen = conversationForAccess(conversation, access, conversation.user_id) as Record<string, unknown>;
      expect(seen).not.toHaveProperty("claude_profile");
      expect(seen).not.toHaveProperty("claude_profile_model");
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
      user_id: owner, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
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
    expect(mate).not.toHaveProperty("claude_profile");
    expect(mate).not.toHaveProperty("claude_profile_model");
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
    expect(mate).not.toHaveProperty("claude_profile");
    expect(mate).not.toHaveProperty("claude_profile_model");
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
    expect(seen.patch).not.toHaveProperty("claude_profile");
    expect(seen.patch).not.toHaveProperty("claude_profile_model");
    expect(projectAction(insert(), mine).patch).toMatchObject(PROFILE);
  });

  test("a teammate's replace and unset entries name neither field either", () => {
    const row = { ...logged(false), patch: { title: "y", ...PROFILE }, unset: ["claude_profile", "draft_message"] };
    const seen = projectAction(row, mate);
    expect(seen.patch).toEqual({ title: "y" });
    expect(seen.unset).toEqual(["draft_message"]);
    const own = projectAction(row, mine);
    expect(own.patch).toMatchObject(PROFILE);
    expect(own.unset).toEqual(["claude_profile", "draft_message"]);
  });

  test("a caller the projection cannot name gets neither field", () => {
    expect(projectAction(insert(), undefined).patch).not.toHaveProperty("claude_profile");
  });

  test("other tables keep their fields for everyone", () => {
    const row = { ...logged(true), entity_type: "tasks", patch: { claude_profile: "kept" } };
    expect(projectAction(row, mate).patch).toEqual({ claude_profile: "kept" });
  });
});

describe("the account a session runs on (a profile named for the login's address)", () => {
  test("only the owner's copy of a conversation carries it", () => {
    const conversation = { _id: "c", user_id: "owner1", title: "x", ...ACCOUNT };
    expect(conversationForAccess(conversation, "owner", conversation.user_id)).toMatchObject(ACCOUNT);
    for (const access of ["team", "summary", "shared"] as const) {
      const seen = conversationForAccess(conversation, access, conversation.user_id) as Record<string, unknown>;
      expect(seen).not.toHaveProperty("cc_account");
      expect(seen).not.toHaveProperty("codex_account");
    }
  });

  test("a co-owner on another person's machine reads none of it, and no model pin either", () => {
    const conversation = { _id: "c", user_id: "owner1", title: "x", ...ACCOUNT, ...PROFILE, cc_account_model_pin: { profile: "ann.lee", model: "m", at: 1, tried: [{ profile: "ann.lee", at: 1 }] } };
    const seen = conversationForAccess(conversation, "owner", "coowner") as Record<string, unknown>;
    for (const key of ["cc_account", "codex_account", "claude_profile", "claude_profile_model", "cc_account_model_pin"]) expect(seen).not.toHaveProperty(key);
    expect(seen.title).toBe("x");
    expect(conversationForAccess(conversation, "team", "mate")).not.toHaveProperty("cc_account_model_pin");
    expect(conversationForAccess(conversation, "owner", "owner1")).toMatchObject({ cc_account: "ann.lee", cc_account_model_pin: conversation.cc_account_model_pin });
  });

  test("a teammate's sync-log cargo carries neither, and the owner's carries both", () => {
    const pin = { profile: "ann.lee", model: "m", at: 1, tried: [{ profile: "ann.lee", at: 1 }] };
    const row: any = {
      position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: "owner", access_grants: ["team:t1", "user:coowner"], full: true,
      patch: buildCargo("conversations", { _id: "c1", title: "x", user_id: "owner", ...ACCOUNT, cc_account_model_pin: pin }, { full: true }).patch,
    };
    for (const viewer of [{ userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) }, { userId: "coowner", heldKeys: new Set(["user:coowner"]) }]) {
      const seen = projectAction(row, viewer);
      for (const key of ["cc_account", "codex_account", "cc_account_model_pin"]) expect(seen.patch).not.toHaveProperty(key);
    }
    expect(projectAction(row, { userId: "owner", heldKeys: new Set(["user:owner"]) }).patch).toMatchObject({ ...ACCOUNT, cc_account_model_pin: pin });
  });
});
