import { expect } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { EXECUTION_PROTOCOL_CAPABILITIES, claimExecutionStartInDb, claimNextDeliveryInDb, initializeFencedExecutionInDb, publishReadyBindingInDb } from "./executionBindings";

// One person's conversation under the fenced delivery protocol, with a daemon ready to take its messages.

export const USER = "users_1" as Id<"users">;
export const OTHER_USER = "users_2" as Id<"users">;
export const CONVERSATION = "conversations_1" as Id<"conversations">;

export function tables(options?: { legacyMessages?: any[] }) {
  return {
    users: [
      { _id: USER, name: "Owner" },
      { _id: OTHER_USER, name: "Other" },
    ],
    conversations: [
      {
        _id: CONVERSATION,
        user_id: USER,
        agent_type: "codex",
        owner_device_id: "device-1",
        status: "active",
        updated_at: 1,
      },
    ],
    pending_messages: options?.legacyMessages ?? [],
    conversation_execution_heads: [],
    execution_bindings: [],
    execution_daemon_boots: [],
    delivery_attempts: [],
  };
}

export function target(overrides: Partial<any> = {}) {
  return {
    requestedAgent: "codex" as const,
    transport: "app-server" as const,
    projectPath: "/work/project",
    configurationRevision: 1,
    model: "gpt-5",
    effort: "high",
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    requiredCapabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    protocolVersion: 1,
    ...overrides,
  };
}

export async function initializeAndReady(db: any) {
  const ctx = { db };
  await initializeFencedExecutionInDb(ctx, USER, {
    conversationId: CONVERSATION,
    target: target(),
    now: 10,
  });
  const claim = await claimExecutionStartInDb(ctx, USER, {
    conversationId: CONVERSATION,
    epoch: 1,
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    configurationRevision: 1,
    protocolVersion: 1,
    requiredCapabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    proposedOperationId: "start-1",
    now: 11,
  });
  expect(claim.state).toBe("claimed");
  const ready = await publishReadyBindingInDb(ctx, USER, {
    conversationId: CONVERSATION,
    epoch: 1,
    requestedAgent: "codex",
    actualAgent: "codex",
    transport: "app-server",
    handle: "thread-1",
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    runtimeId: "runtime-1",
    operationId: "start-1",
    appliedConfigurationRevision: 1,
    protocolVersion: 1,
    capabilities: [...EXECUTION_PROTOCOL_CAPABILITIES],
    now: 12,
  });
  expect(ready.accepted).toBe(true);
  return ctx;
}

export async function claimDelivery(ctx: any, expectedMessageId?: any) {
  return await claimNextDeliveryInDb(ctx, USER, {
    conversationId: CONVERSATION,
    expectedMessageId,
    executionEpoch: 1,
    configurationRevision: 1,
    ownerDeviceId: "device-1",
    daemonBootId: "boot-1",
    runtimeId: "runtime-1",
    now: 20,
  });
}
