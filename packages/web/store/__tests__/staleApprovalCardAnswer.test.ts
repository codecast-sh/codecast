// A tab still shows an approval card open after someone answered it on another device, and the person answers it
// there. The server drops the late answer (dispatch's pending guard, ct-112359) instead of refusing it, so the write
// lands quietly: no failure toast, no error report, and the card ends showing the answer the server holds once its
// echo arrives. Before, the server threw "This approval card is already answered" and the person saw a failure (eg-6391).
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";

const captured: unknown[] = [];
const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: (e: unknown) => { captured.push(e); } }));

const { toast } = await import("sonner");
const { useInboxStore } = await import("../inboxStore");
const { makeAppDispatch } = await import("../../lib/hostedKick");

const s = () => useInboxStore.getState() as any;
const D = "e".repeat(32);
const NOW = Date.now();
const owner = {};
const sent: Array<{ action: string; patches: any }> = [];
// The server as it is now: it takes the late write and returns, writing nothing.
beforeAll(() => s()._setDispatch(makeAppDispatch(async ({ action, patches }) => { sent.push({ action, patches }); return null; }, async () => {}), { owner }));
afterAll(() => s()._clearDispatch(owner));

const card = (over: Record<string, unknown> = {}) => ({
  _id: D, short_id: "sd-9", conversation_id: "c1", session_id: "s1", question: "Merge this change?",
  options: [{ label: "Approve merge" }, { label: "Revise" }, { label: "Drop" }], blocking: true, created_at: NOW - 60_000,
  approval_card: true, status: "pending", ...over,
});
const flush = () => new Promise((r) => setTimeout(r, 20));

test("a stale tab's answer to an approval card answered elsewhere ends on the server's answer, with no failure", async () => {
  const toasts = spyOn(toast, "error").mockImplementation(() => "" as any);
  try {
    useInboxStore.setState({
      currentUser: { _id: "u1" }, sessionDecisions: { [D]: card() }, pending: {}, dispatchErrors: 0, lastDispatchFailure: null,
      addOptimisticMessage: () => "client-1", sendMessage: () => {},
    } as any);

    // The stale tab answers Revise; it paints at once and the write goes out.
    s().answerDecision(D, { index: 1 });
    expect(s().sessionDecisions[D]).toMatchObject({ status: "answered", answer_index: 1 });
    await flush();
    expect(sent.map((c) => [c.action, Object.keys(c.patches?.session_decisions ?? {})])).toContainEqual(["answerDecision", [D]]);

    // The echo carries what the server holds: Approve merge, answered by Ashot on another device.
    const server = card({ status: "answered", answer_index: 0, resolved_at: NOW - 30_000, answered_by: { kind: "user", id: "u2" } });
    s().syncTable("sessionDecisions", [server], { isDelta: true });
    await flush();
    expect(s().sessionDecisions[D]).toMatchObject({ status: "answered", answer_index: 0, resolved_at: NOW - 30_000, answered_by: { kind: "user", id: "u2" } });

    // Nothing failed: no error report, no failure mark, no toast.
    expect(captured).toEqual([]);
    expect(s().dispatchErrors).toBe(0);
    expect(s().lastDispatchFailure).toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    toasts.mockRestore();
  }
});
