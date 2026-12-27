import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { activeStatusAcksInjected } from "./managedSessions";
import { retryPendingMessageForUser } from "./pendingMessages";
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";

// Observed processing states (working/thinking/compacting/permission_blocked)
// NEVER prove that a specific injected pending_messages row reached the agent:
// a heartbeat from an already-running turn (mid-turn send) or a later turn
// after a dropped send falsely marked rows terminal "delivered" with no echo,
// hiding lost messages from the healer forever (2026-12-24).
describe("activeStatusAcksInjected", () => {
  test("observed processing states never ack injected messages without an echo", () => {
    for (const s of ["working", "thinking", "compacting", "permission_blocked"]) {
      expect(activeStatusAcksInjected(s, undefined)).toBe(false);
      expect(activeStatusAcksInjected(s, false)).toBe(false);
      expect(activeStatusAcksInjected(s, true)).toBe(false);
    }
  });

  test("settled states ack nothing", () => {
    for (const s of ["idle", "waiting", "stopped", "connected"]) {
      expect(activeStatusAcksInjected(s, undefined)).toBe(false);
    }
  });
});

describe("structural message delivery confirmation", () => {
  async function setup() {
    const t = convexTest(schema, allModules);
    const now = 1_800_000_000_000;
    const ids = await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { name: "Ashot", email: "a@example.com" } as any);
      const convId = await ctx.db.insert("conversations", {
        user_id: userId,
        claude_session_id: "sess-owl",
        title: "Aurora owl toy build",
        status: "active",
        agent_type: "claude_code",
        message_count: 1,
        has_pending_messages: true,
        created_at: now - 60_000,
        updated_at: now - 60_000,
      } as any);
      await ctx.db.insert("managed_sessions", {
        user_id: userId,
        session_id: "sess-owl",
        conversation_id: convId,
        agent_status: "thinking",
        last_heartbeat: now,
        created_at: now - 60_000,
      } as any);
      return { userId, convId };
    });
    return { t, now, ...ids, asUser: t.withIdentity({ subject: String(ids.userId) }) };
  }

  test("updateAgentStatus working/thinking leaves a paste-verified injected row un-acked", async () => {
    const { t, now, userId, convId, asUser } = await setup();
    const photosId = await t.run(async (ctx) =>
      ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: "[Image 1] [Image 2]",
        client_id: "c_photos",
        status: "injected",
        paste_verified_at: now - 10_000,
        retry_count: 0,
        created_at: now - 15_000,
      } as any)
    );

    const res = await asUser.mutation(api.managedSessions.updateAgentStatus, {
      conversation_id: convId,
      agent_status: "thinking",
    });
    expect(res.applied).toBe(true);

    const row = await t.run((ctx) => ctx.db.get(photosId));
    expect(row?.status).toBe("injected");
    expect(row?.delivered_at).toBeUndefined();
  });

  test("echoing a later send fails an earlier bypassed paste-verified injected row as unconfirmed, while a late echo still settles it", async () => {
    const { t, now, userId, convId, asUser } = await setup();
    const { photosId, controlId, afterId, goId } = await t.run(async (ctx) => {
      const photosId = await ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: "[Image 1] [Image 2]",
        client_id: "c_photos",
        status: "injected",
        paste_verified_at: now - 50_000,
        retry_count: 0,
        created_at: now - 55_000,
      } as any);
      const controlId = await ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: '{"__cc_poll":true,"keys":["1"]}',
        status: "injected",
        paste_verified_at: now - 50_000,
        retry_count: 0,
        created_at: now - 55_000,
      } as any);
      const goId = await ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: "go",
        client_id: "c_go",
        status: "injected",
        paste_verified_at: now - 2_000,
        retry_count: 0,
        created_at: now - 5_000,
      } as any);
      // Pasted AFTER "go" was created: not bypassed by "go".
      const afterId = await ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: "follow up",
        client_id: "c_after",
        status: "injected",
        paste_verified_at: now - 1_000,
        retry_count: 0,
        created_at: now - 2_000,
      } as any);
      return { photosId, controlId, afterId, goId };
    });

    await asUser.mutation(api.messages.addMessages, {
      conversation_id: convId,
      echo_ids: true,
      messages: [
        { role: "user", content: "go", message_uuid: "uuid-go", timestamp: now, delivery_ids: [String(goId)] },
      ],
    });

    const afterGo = await t.run(async (ctx) => ({
      photos: await ctx.db.get(photosId),
      control: await ctx.db.get(controlId),
      after: await ctx.db.get(afterId),
      go: await ctx.db.get(goId),
    }));
    expect(afterGo.go?.status).toBe("delivered");
    expect(afterGo.photos?.status).toBe("failed");
    expect(afterGo.photos?.delivery_disposition_reason).toBe(UNCONFIRMED_DELIVERY_REASON);
    expect(afterGo.control?.status).toBe("injected");
    expect(afterGo.after?.status).toBe("injected");

    // Non-terminal: if a late echo arrives, it still settles cleanly to delivered.
    await asUser.mutation(api.messages.addMessages, {
      conversation_id: convId,
      echo_ids: true,
      messages: [
        { role: "user", content: "[Image 1] [Image 2]", message_uuid: "uuid-photos", timestamp: now + 1000, delivery_ids: [String(photosId)] },
      ],
    });
    const settled = await t.run((ctx) => ctx.db.get(photosId));
    expect(settled?.status).toBe("delivered");
    expect(settled?.delivery_disposition_reason).toBeUndefined();
    expect(settled?.echo_message_id).toBeDefined();
  });

  test("retryPendingMessageForUser re-pends an unconfirmed row and stamps user_retried_at", async () => {
    const { t, now, userId, convId } = await setup();
    const photosId = await t.run(async (ctx) =>
      ctx.db.insert("pending_messages", {
        conversation_id: convId,
        from_user_id: userId,
        owner_user_id: userId,
        content: "[Image 1]",
        client_id: "c_photos",
        status: "failed",
        delivery_disposition_reason: UNCONFIRMED_DELIVERY_REASON,
        paste_verified_at: now - 40_000,
        retry_count: 0,
        created_at: now - 45_000,
      } as any)
    );

    const status = await t.run((ctx) => retryPendingMessageForUser(ctx as any, userId, convId, { clientId: "c_photos" }));
    expect(status).toBe("pending");

    const retried = await t.run((ctx) => ctx.db.get(photosId));
    expect(retried?.status).toBe("pending");
    expect(retried?.paste_verified_at).toBeUndefined();
    expect(retried?.delivery_disposition_reason).toBeUndefined();
    expect(typeof retried?.user_retried_at).toBe("number");
  });
});
