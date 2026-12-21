// The store's redeemShareToken action rides dispatch to the same write the
// public redeemShareToken mutation makes: a viewer's durable redemption,
// renewed when a rotated link presents a new token.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const viewer = await ctx.db.insert("users", { name: "Viewer" } as any);
    const conv = await ctx.db.insert("conversations", {
      short_id: "jx7shr1", user_id: owner, owner_user_id: owner, is_private: true, agent_type: "claude_code", status: "active", session_id: "s-share",
      started_at: Date.now(), updated_at: Date.now(), message_count: 0, title: "Shared", share_token: "tok_one",
    } as any);
    return { viewer, conv };
  });
  return { t, ...ids };
}

describe("dispatch redeemShareToken", () => {
  test("records the redemption, renews it on a rotated token, and ignores an unknown one", async () => {
    const { t, viewer, conv } = await setup();
    const as = t.withIdentity({ subject: `${String(viewer)}|test` });
    const redemptions = () => t.run((ctx) => ctx.db.query("share_redemptions").collect());

    await as.mutation(api.dispatch.dispatch, { action: "redeemShareToken", args: ["tok_one"] } as any);
    expect((await redemptions()).map((r) => [r.conversation_id, r.user_id, r.token])).toEqual([[conv, viewer, "tok_one"]]);

    await t.run((ctx) => ctx.db.patch(conv, { share_token: "tok_two" } as any));
    await as.mutation(api.dispatch.dispatch, { action: "redeemShareToken", args: ["tok_two"] } as any);
    expect((await redemptions()).map((r) => r.token)).toEqual(["tok_two"]);

    await as.mutation(api.dispatch.dispatch, { action: "redeemShareToken", args: ["tok_gone"] } as any);
    expect((await redemptions()).map((r) => r.token)).toEqual(["tok_two"]);
  });
});
