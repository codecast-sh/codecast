// Fleet rows and the work queue. A worker under a parent goes through the
// subagent fleet (subagentFleet.ts), whose drain starts it once its slot
// frees. Only a caller whose start may wait in the work queue (`cast spawn
// --subagent`) makes a fleet row that waits there too: a Ship session and a
// line-chat reply are fleet rows that start as soon as the fleet admits them.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { admitSubagent, fleetSlotOf } from "./subagentFleet";
import { spawnSessionCore } from "./spawn";
import { normalizeSubagentCaps } from "@codecast/shared/contracts";
import type { Id } from "./_generated/dataModel";
import { GB, TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);

describe("a fleet row on a full machine", () => {
  test("a Ship session (pinned to the change's machine) starts at once", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.conv("parent", { message_count: 3 });
    // As startShipCore spawns it.
    const { conversationId } = await w.t.run((ctx) => spawnSessionCore(ctx, w.user, {
      targetDeviceId: "mac", projectPath: "/repo", gitRoot: "/repo", title: "Ship · ct-1", prompt: "ship it",
      subagentFields: { parent_conversation_id: parent, is_subagent: true }, spawnerConversationId: parent,
      fleet: { device: null, caps: normalizeSubagentCaps(undefined) },
    }));
    expect((await w.row(conversationId)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([{ conversation: String(conversationId), device: "mac" }]);
  });

  test("a line-chat reply starts at once", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const lead = await w.conv("lead", { message_count: 3 });
    // As lineChat.send spawns it under the project's lead session.
    const { conversationId } = await w.t.run((ctx) => spawnSessionCore(ctx, w.user, {
      projectPath: "/repo", gitRoot: "/repo", title: "Project · line chat", prompt: "what broke?",
      subagentFields: { parent_conversation_id: lead, is_subagent: true }, spawnerConversationId: lead,
      fleet: { device: null, caps: normalizeSubagentCaps(undefined) },
    }));
    expect((await w.row(conversationId)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([{ conversation: String(conversationId), device: "mac" }]);
  });

  test("a fleet row admitted with no word from its caller starts at once", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const parent = await w.conv("parent");
    const id = await w.conv("ship", { parent_conversation_id: parent, is_subagent: true });
    await w.t.run((ctx) => admitSubagent(ctx, id, w.user, { device: null, caps: normalizeSubagentCaps(undefined), start: { agentType: "claude", projectPath: "/repo", sessionId: "s-ship", createdAt: Date.now() } as any }));
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    expect(await w.starts()).toEqual([{ conversation: String(id), device: "mac" }]);
  });

  test("a `cast spawn --subagent` worker still waits in the work queue", async () => {
    const w = await world({ machines: [{ id: "mac", free: 2 * GB }] });
    const lead = await w.conv("lead", { message_count: 3 });
    const res = await w.t.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, prompt: "check it", agent_type: "claude_code", project_path: "/repo", git_root: "/repo", parent_session: String(lead), subagent_caps: {},
    });
    expect(res.start_queue_place).toBe(1);
    const row = await w.row(res.conversation_id as Id<"conversations">);
    expect(await w.t.run((ctx) => fleetSlotOf(ctx, row))).toBe("running");
    expect(row.start_queue_key).toBeDefined();
    expect(await w.starts()).toEqual([]);
  });
});
