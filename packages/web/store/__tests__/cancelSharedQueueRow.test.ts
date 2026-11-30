import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { heldQueueRowsOf } from "../../lib/sharedQueue";

// ct-103956: "Take it out of the queue" in SharedQueue calls cancelPendingMessage
// with the row's message_id. The row is drawn from pendingMessageStatus[conv].inflight,
// so the press must take it out of that list at once, and a refused cancel must put it back.
const row = (id: string, at: number) => ({
  message_id: id, created_at: at, status: "held", queued: true, content: `msg ${id}`,
});

function seed() {
  useInboxStore.setState({
    pendingMessages: {},
    pendingMessageStatus: { conv: { _id: "conv", message_id: "a", status: "held", inflight: [row("a", 1), row("b", 2)] } } as any,
    pending: {},
  });
}

const shown = () => heldQueueRowsOf((useInboxStore.getState() as any).pendingMessageStatus?.conv).map((r) => r.message_id);

describe("removing a row from the shared queue", () => {
  afterEach(() => useInboxStore.getState()._clearRuntimeBindings());

  test("the row leaves the queue on the press, before the server answers", async () => {
    seed();
    let answer!: (v: string) => void;
    useInboxStore.getState()._setDispatch(() => new Promise<string>((r) => { answer = r; }));
    const done = useInboxStore.getState().cancelPendingMessage("conv", { messageId: "b" });
    const onPress = shown();
    answer("cancelled");
    await done;
    expect(onPress).toEqual(["a"]);
  });

  test("a refused cancel puts the row back", async () => {
    seed();
    useInboxStore.getState()._setDispatch(() => Promise.reject(new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: This message is already being delivered to the session\n  Called by client")));
    await useInboxStore.getState().cancelPendingMessage("conv", { messageId: "b" }).catch(() => {});
    expect(shown()).toEqual(["a", "b"]);
  });
});
