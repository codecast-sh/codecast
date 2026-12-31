import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// Every waiting message lives on the conversation's pending status row
// (pendingMessageStatus[conv].inflight). One more waiting behind the same head
// changes only that array while the primary row's scalars stay put, so the
// push must still land.
const CONV = "jx7conv00000000000000000000000qq";
const row = (id: string, at: number, extra: Record<string, unknown> = {}) =>
  ({ message_id: id, created_at: at, status: "held", queued: true, content: `msg ${id}`, from_name: "Ann", ...extra });
const status = (inflight: any[]) => ({ _id: CONV, conversation_id: CONV, ...inflight[0], inflight });

describe("shared queue in the store", () => {
  beforeEach(() => {
    useInboxStore.setState({ pendingMessageStatus: {}, pendingMessages: {}, pending: {} } as any);
  });

  const inflight = () => ((useInboxStore.getState() as any).pendingMessageStatus[CONV]?.inflight ?? []).map((r: any) => r.message_id);

  it("lands a push that only adds a queued row behind the same head", () => {
    useInboxStore.getState().syncTable("pendingMessageStatus", [status([row("a", 1)])]);
    useInboxStore.getState().syncTable("pendingMessageStatus", [status([row("a", 1), row("b", 2)])]);
    expect(inflight()).toEqual(["a", "b"]);
  });
});
