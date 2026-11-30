import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { heldQueueRowsOf } from "../../lib/sharedQueue";
import { applyDispatchFailure } from "../../lib/dispatchBinding";

// ct-103956: "Take it out of the queue" in SharedQueue calls cancelPendingMessage
// with the row's message_id. The row is drawn from pendingMessageStatus[conv].inflight,
// so the press must take it out of that list at once, a push from before the
// cancel must not bring it back, and a refused cancel must put it back.
const row = (id: string, at: number, extra: Record<string, unknown> = {}) => ({
  message_id: id, created_at: at, status: "held", queued: true, content: `msg ${id}`, ...extra,
});
const push = (inflight: any[], extra: Record<string, unknown> = {}) =>
  useInboxStore.getState().syncTable("pendingMessageStatus", [{ _id: "conv", conversation_id: "conv", inflight, ...extra }]);

function seed() {
  useInboxStore.setState({
    pendingMessages: {},
    pendingMessageStatus: { conv: { _id: "conv", message_id: "a", status: "held", inflight: [row("a", 1), row("b", 2)] } } as any,
    pending: {},
    lastDispatchFailure: null,
  } as any);
}

const s = () => useInboxStore.getState() as any;
const shown = () => heldQueueRowsOf(s().pendingMessageStatus?.conv).map((r) => r.message_id);
const unanswered = () => {
  let answer!: (v: string) => void;
  s()._setDispatch(() => new Promise<string>((r) => { answer = r; }));
  return (v: string) => answer(v);
};

describe("removing a row from the shared queue", () => {
  afterEach(() => {
    s()._setDispatchError(() => {});
    s()._clearRuntimeBindings();
  });

  test("the row leaves the queue on the press, before the server answers", async () => {
    seed();
    const answer = unanswered();
    const done = s().cancelPendingMessage("conv", { messageId: "b" });
    const onPress = shown();
    answer("cancelled");
    await done;
    expect(onPress).toEqual(["a"]);
  });

  test("cancelling the primary row drops it and keeps the rest of the queue", async () => {
    seed();
    const answer = unanswered();
    const done = s().cancelPendingMessage("conv", { messageId: "a" });
    expect(shown()).toEqual(["b"]);
    expect(s().pendingMessageStatus.conv.message_id).toBeUndefined();
    answer("cancelled");
    await done;
  });

  test("a push from before the cancel does not bring the row back; a newer one is taken as it is", async () => {
    seed();
    const answer = unanswered();
    const done = s().cancelPendingMessage("conv", { messageId: "a" });
    push([row("a", 1), row("b", 2)], { updated_at: 5 });
    expect(shown()).toEqual(["b"]);
    push([row("b", 2), row("c", 3)], { updated_at: 6 });
    expect(shown()).toEqual(["b", "c"]);
    answer("cancelled");
    await done;
  });

  test("cancelling an id not in the queue leaves the queue as it is", async () => {
    seed();
    const answer = unanswered();
    const done = s().cancelPendingMessage("conv", { messageId: "zz" });
    expect(shown()).toEqual(["a", "b"]);
    answer("not_found");
    await done;
  });

  test("a refused cancel puts the row back in its place and says so", async () => {
    seed();
    s()._setDispatchError(applyDispatchFailure);
    s()._setDispatch(() => Promise.reject(new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: This message is already being delivered to the session\n  Called by client")));
    await s().cancelPendingMessage("conv", { messageId: "a" }).catch(() => {});
    expect(shown()).toEqual(["a", "b"]);
    expect(s().lastDispatchFailure?.action).toBe("cancelPendingMessage");
    // And the server's own held row stays in line on the next push.
    push([row("a", 1), row("b", 2)], { updated_at: 7 });
    expect(shown()).toEqual(["a", "b"]);
  });
});
