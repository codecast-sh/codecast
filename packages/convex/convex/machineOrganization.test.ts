import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { everydayMachines } from "@codecast/shared/contracts";

// Persisted roster -> authenticated team query -> the same picker contract as web and phone.
test("shared infrastructure stays administrable without becoming an everyday choice", async () => {
  const t = convexTest(schema, allModules);
  const token = "machine-organization-test";
  await t.run(async ctx => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const viewer = await ctx.db.insert("users", { name: "Viewer" } as any);
    const team = await ctx.db.insert("teams", { name: "Union", created_by: owner, created_at: 1 } as any);
    for (const user_id of [owner, viewer]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: viewer, token_hash: await hashToken(token), name: "test", created_at: 1, last_used_at: 1 } as any);
    for (const [device_id, purpose] of [["worker", "ci: acme/app pool"], ["shared", undefined]] as const) {
      await ctx.db.insert("devices", { user_id: owner, device_id, label: device_id, platform: "linux", is_remote: true, last_seen: Date.now(), reserved_for: purpose } as any);
      await ctx.db.insert("device_shares", { user_id: owner, device_id, team_id: team, shared_at: 1 });
    }
  });
  const rows = await t.query(api.devices.listAgentBoxes, { api_token: token });
  expect(rows).toHaveLength(2);
  expect(rows.find(d => d.device_id === "worker")?.infrastructure).toBe(true);
  expect(rows.find(d => d.device_id === "worker")).not.toHaveProperty("reserved_for");
  expect(everydayMachines(rows).map(d => d.device_id)).toEqual(["shared"]);
  expect(everydayMachines(rows, "worker")).toHaveLength(2);
});
