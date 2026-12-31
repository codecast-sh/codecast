// The fenced session the execution binding tests start from: a ready codex runtime on one device, and the steps that
// queue, claim and fence a delivery on it.
import { expect } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { enqueuePendingMessage } from "./pendingMessages";
import {
  EXECUTION_PROTOCOL_CAPABILITIES,
  claimExecutionStartInDb,
  claimNextDeliveryInDb,
  initializeFencedExecutionInDb,
  publishReadyBindingInDb,
  recordExecutionSuccessorIntentInDb,
} from "./executionBindings";

export const USER = "users_1" as Id<"users">;
export const OTHER_USER = "users_2" as Id<"users">;
export const CONVERSATION = "conversations_1" as Id<"conversations">;
export const OTHER_CONVERSATION = "conversations_2" as Id<"conversations">;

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

export function supportedTransport(agent: string): "tmux" | "app-server" {
  return agent === "codex" ? "app-server" : "tmux";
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

export function fence(permit: any) {
  return {
    messageId: permit.messageId,
    deliveryId: permit.deliveryId,
    conversationSequence: Number(permit.conversationSequence),
    attemptId: permit.attemptId,
    conversationId: CONVERSATION,
    executionEpoch: permit.executionEpoch,
    configurationRevision: permit.configurationRevision,
    ownerDeviceId: permit.ownerDeviceId,
    daemonBootId: permit.daemonBootId,
    runtimeId: permit.runtimeId,
  };
}

export async function enqueue(ctx: any, clientId: string, content = clientId) {
  const conversation = await ctx.db.get(CONVERSATION);
  return await enqueuePendingMessage(ctx, conversation, USER, {
    content,
    client_id: clientId,
  });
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

export async function recordRestartIntent(
  ctx: any,
  intentId: string,
  policy: "drain-current" | "cancel-unstarted",
  now: number,
) {
  return await recordExecutionSuccessorIntentInDb(ctx, USER, {
    conversationId: CONVERSATION,
    intentId,
    expectedCurrentEpoch: 1,
    kind: "restart",
    policy,
    now,
  });
}
