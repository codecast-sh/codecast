import { beforeEach, describe, expect, test } from "bun:test";
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";
import { pendingMessageHoldReason, pendingMessageUnconfirmed } from "@codecast/web/lib/pendingBanner";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { mobilePendingStatusKind } from "./pendingMessageStatus";

const CONV_ID = "conv_mobile_unconfirmed_test";

beforeEach(() => {
  useInboxStore.setState({ pendingMessages: {} } as any);
});

describe("mobilePendingStatusKind", () => {
  test("an unconfirmed message marked _isFailed by the coverage poll renders only unconfirmed, never Failed to send", () => {
    const clientId = "optimistic_1700000000000_photos";
    useInboxStore.getState().addOptimisticMessage(CONV_ID, "[Image 1]", undefined, clientId, 1_700_000_000_000);
    // Simulate StoreSyncBridge's coverage poll: getMessageCoverageV2 returns
    // failed rows including unconfirmed ones, and markOptimisticAsFailed sets
    // _isFailed while leaving _isOptimistic on.
    useInboxStore.getState().markOptimisticAsFailed(CONV_ID, clientId);

    const item = useInboxStore.getState().pendingMessages[CONV_ID]?.[0];
    expect(item?._isOptimistic).toBe(true);
    expect(item?._isFailed).toBe(true);

    const pending = {
      message_id: "pm_photos",
      client_id: clientId,
      status: "failed",
      hold_reason: UNCONFIRMED_DELIVERY_REASON,
      inflight: [{ message_id: "pm_photos", client_id: clientId, status: "failed", hold_reason: UNCONFIRMED_DELIVERY_REASON }],
    };
    const isPending = !!(item?._isOptimistic || item?._isQueued);
    const key = item?._clientId ?? item?._id ?? "";
    const isUnconfirmed = isPending && pendingMessageUnconfirmed(key, pending);
    const holdReason = isPending ? pendingMessageHoldReason(key, pending) : undefined;

    expect(isUnconfirmed).toBe(true);
    expect(
      mobilePendingStatusKind({
        isUnconfirmed,
        isFailed: item?._isFailed,
        isPending,
        isQueued: !!item?._isQueued,
        holdReason,
        hosted: false,
        agentMidTurn: true,
      }),
    ).toBe("unconfirmed");
  });

  test("a genuine send failure (not unconfirmed) renders failed", () => {
    expect(
      mobilePendingStatusKind({
        isUnconfirmed: false,
        isFailed: true,
        isPending: true,
        isQueued: false,
        holdReason: undefined,
        hosted: false,
        agentMidTurn: true,
      }),
    ).toBe("failed");
  });

  test("held wins, a mid-turn send draws nothing, and a queued send stays queued", () => {
    expect(
      mobilePendingStatusKind({ isUnconfirmed: false, isFailed: false, isPending: true, isQueued: true, holdReason: "waiting for dialog", hosted: false, agentMidTurn: true }),
    ).toBe("held");
    expect(
      mobilePendingStatusKind({ isUnconfirmed: false, isFailed: false, isPending: true, isQueued: false, holdReason: undefined, hosted: false, agentMidTurn: true }),
    ).toBe(null);
    expect(
      mobilePendingStatusKind({ isUnconfirmed: false, isFailed: false, isPending: true, isQueued: true, holdReason: undefined, hosted: true, agentMidTurn: true }),
    ).toBe("queued");
  });
});
