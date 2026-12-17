// A permission card the session already settled (cancelled when it ended, expired with its machine, or answered the
// other way on another device) is still open in a tab, and the person presses Approve. The server lets the late press
// land quietly (permissions.updatePermissionStatus, ct-113218) instead of throwing "Permission already resolved", so
// the press costs nothing: no failure toast, no error report, and the card stays gone. A real refusal (an unknown
// card) still fails and is still reported. Before, every late press was reported as a failed write (eg-6535).
import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";

const captured: unknown[] = [];
const analytics = await import("../../lib/analytics");
mock.module("../../lib/analytics", () => ({ ...analytics, captureError: (e: unknown) => { captured.push(e); } }));

const { toast } = await import("sonner");
const { useInboxStore } = await import("../inboxStore");
const { applyDispatchFailure, makeDispatchBinding } = await import("../../lib/dispatchBinding");

const s = () => useInboxStore.getState() as any;
const CONV = "jx7conv00000000000000000000000aa";
const P1 = "jx7perm00000000000000000000000p1";
const P2 = "jx7perm00000000000000000000000p2";
const GONE = "jx7perm00000000000000000000000p9";
const owner = {};
const sent: Array<{ action: string; args: any[] }> = [];
// The server as it is now: a press on a settled card returns its id and writes nothing; an unknown card is refused.
beforeAll(() => {
  s()._setDispatch(makeDispatchBinding(async ({ action, args }) => {
    sent.push({ action, args });
    if (action === "resolvePermission" && args[0] === GONE) throw new Error("[CONVEX M(dispatch:dispatch)] Server Error Uncaught Error: Permission not found");
    return args[0];
  }), { owner });
  s()._setDispatchError(applyDispatchFailure);
});
afterAll(() => {
  s()._clearDispatch(owner);
  s()._setDispatchError(() => {});
});

const perm = (id: string) => ({ _id: id, conversation_id: CONV, session_id: "s1", tool_name: "Bash", status: "pending", created_at: Date.now() });
// The feeder's options: each push is the complete pending set for CONV.
const permOpts = { pruneAbsentScope: (row: any) => row?.conversation_id === CONV };
const flush = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  captured.length = 0;
  sent.length = 0;
  useInboxStore.setState({ pendingPermissions: {}, questionResolutions: {}, pending: {}, dispatchErrors: 0, lastDispatchFailure: null } as any);
});

test("a press on a card the server already settled leaves it gone, with no failure", async () => {
  const toasts = spyOn(toast, "error").mockImplementation(() => "" as any);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The tab still shows P1; on the server it was cancelled when the session ended.
    s().syncTable("pendingPermissions", [perm(P1), perm(P2)], permOpts);
    s().resolvePermission(P1, "approved");
    expect(s().pendingPermissions[P1]).toBeUndefined();
    await flush();
    expect(sent).toEqual([{ action: "resolvePermission", args: [P1, "approved"] }]);

    // The server's next push is its pending set, which no longer holds P1.
    s().syncTable("pendingPermissions", [perm(P2)], permOpts);
    await flush();
    expect(s().pendingPermissions[P1]).toBeUndefined();
    expect(s().pendingPermissions[P2]).toBeTruthy();

    // Nothing failed: no error report, no failure mark, no toast.
    expect(captured).toEqual([]);
    expect(s().dispatchErrors).toBe(0);
    expect(s().lastDispatchFailure).toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  } finally {
    toasts.mockRestore();
    errors.mockRestore();
  }
});

test("a press on a card the server does not know still fails and is reported", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    s().syncTable("pendingPermissions", [perm(GONE)], permOpts);
    s().resolvePermission(GONE, "approved");
    await flush();
    expect(captured).toHaveLength(1);
    expect(String((captured[0] as Error).message)).toContain("Permission not found");
    expect(s().lastDispatchFailure).toMatchObject({ action: "resolvePermission" });
  } finally {
    errors.mockRestore();
  }
});
