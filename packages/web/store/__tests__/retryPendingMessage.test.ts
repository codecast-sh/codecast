import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";

describe("retry the existing pending message", () => {
  afterEach(() => useInboxStore.getState()._clearRuntimeBindings());

  test("keeps the original text and attachments and dispatches its client identity", async () => {
    const calls: any[] = [];
    useInboxStore.setState({ pendingMessages: { conv: [{
      _id: "client", _clientId: "client", role: "user", content: "original text", timestamp: 1,
      _isOptimistic: true, _isFailed: true, images: [{ storage_id: "image" }],
    }] as any }, pending: {} });
    useInboxStore.getState()._setDispatch(async (...args: any[]) => { calls.push(args); return "pending"; });
    const result = useInboxStore.getState().retryPendingMessage("conv", { clientId: "client" });
    expect(useInboxStore.getState().pendingMessages.conv).toHaveLength(1);
    expect(useInboxStore.getState().pendingMessages.conv[0]).toMatchObject({ content: "original text", images: [{ storage_id: "image" }] });
    expect(useInboxStore.getState().pendingMessages.conv[0]._isFailed).toBe(true);
    expect(await result).toBe("pending");
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(["retryPendingMessage", ["conv", { clientId: "client" }]]);
  });

  test("server-backed retry uses the queue id and creates no optimistic copy", async () => {
    useInboxStore.setState({ pendingMessages: {}, pending: {} });
    const calls: any[] = [];
    useInboxStore.getState()._setDispatch(async (...args: any[]) => { calls.push(args); return "pending"; });
    await useInboxStore.getState().retryPendingMessage("conv", { messageId: "server-id" });
    expect(useInboxStore.getState().pendingMessages).toEqual({});
    expect(calls[0].slice(0, 2)).toEqual(["retryPendingMessage", ["conv", { messageId: "server-id" }]]);
  });
});

describe.each(["send_held", "pending_hold_reason"] as const)("retry of a message held with %s", (field) => {
  afterEach(() => useInboxStore.getState()._clearRuntimeBindings());
  const HELD = "agy is signed out on this machine (Test Box)";
  const id = "k17heldaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const serverRow = (held: string | null, updated_at: number): any => ({ _id: id, session_id: "s", title: "Held", updated_at, message_count: 0, has_pending: true, [field]: held });

  test("lets go at once, and takes the hold again when the server still reports it", async () => {
    useInboxStore.setState({ sessions: {}, pendingMessages: {}, pending: {}, pendingMessageStatus: { [id]: { message_id: "msg", status: "pending", hold_reason: HELD } } } as any);
    const st = () => useInboxStore.getState();
    st()._setDispatch(async () => "pending");
    st().syncTable("sessions", [serverRow(HELD, 1)]);
    expect(st().sessions[id][field]).toBe(HELD);

    const sent = st().retryPendingMessage(id, { messageId: "msg", force: true });
    expect(st().sessions[id][field]).toBeNull();
    await sent;

    st().syncTable("sessions", [serverRow(HELD, 2)]);
    expect(st().sessions[id][field]).toBe(HELD);
  });
});

describe("cancel the existing pending message", () => {
  afterEach(() => useInboxStore.getState()._clearRuntimeBindings());

  test("drops the optimistic bubble and dispatches its client identity", async () => {
    const calls: any[] = [];
    useInboxStore.setState({
      pendingMessages: { conv: [{
        _id: "client", _clientId: "client", role: "user", content: "continue", timestamp: 1,
        _isOptimistic: true,
      }] as any },
      pendingMessageStatus: { conv: { message_id: "msg", client_id: "client", status: "pending" } } as any,
      pending: {},
    });
    useInboxStore.getState()._setDispatch(async (...args: any[]) => { calls.push(args); return "cancelled"; });
    expect(await useInboxStore.getState().cancelPendingMessage("conv", { clientId: "client" })).toBe("cancelled");
    expect(useInboxStore.getState().pendingMessages.conv).toBeUndefined();
    expect((useInboxStore.getState() as any).pendingMessageStatus.conv).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(["cancelPendingMessage", ["conv", { clientId: "client" }]]);
  });

  test("a server-backed cancel drops the synthesized bubble by queue id", async () => {
    const calls: any[] = [];
    useInboxStore.setState({
      pendingMessages: { conv: [{
        _id: "serverpending_msg", role: "user", content: "continue", timestamp: 1, _isOptimistic: true,
      }] as any },
      pendingMessageStatus: { conv: { message_id: "msg", status: "pending" } } as any,
      pending: {},
    });
    useInboxStore.getState()._setDispatch(async (...args: any[]) => { calls.push(args); return "cancelled"; });
    await useInboxStore.getState().cancelPendingMessage("conv", { messageId: "msg" });
    expect(useInboxStore.getState().pendingMessages.conv).toBeUndefined();
    expect((useInboxStore.getState() as any).pendingMessageStatus.conv).toBeUndefined();
    expect(calls[0].slice(0, 2)).toEqual(["cancelPendingMessage", ["conv", { messageId: "msg" }]]);
  });
});
