// ct-105745: closing the notifications panel marks the ids it saw on open as
// read. The idle digest (sessions_need_input) is deleted and re-created while
// the panel is open, so the saved id is gone and notifications.markAsRead
// refuses with "Notification not found". A read mark is bookkeeping nobody
// asked for: its refusal must not be counted, toasted or reported.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { applyDispatchFailure } from "../dispatchBinding";

const store = () => useInboxStore.getState();
const NOTIFICATION = "n".repeat(32);
// The refusal as eg-3424 recorded it.
const GONE = new Error(
  "[CONVEX M(dispatch:dispatch)] [Request ID: 4b1c0e7a9d2f6e31] Server Error\n" +
  "Uncaught Error: Uncaught Error: Notification not found\n" +
  "    at handler [as handler] (../../convex/notifications.ts:457:21)\n" +
  "    at async markNotificationRead (../../convex/dispatch.ts:2786:11)");

describe("a read mark for a notification removed meanwhile", () => {
  beforeEach(() => {
    useInboxStore.setState({ lastDispatchFailure: null } as any);
    store()._setDispatch(async () => null);
  });
  afterEach(() => store()._clearRuntimeBindings());

  test("is not counted, toasted or reported as a failed write", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = store().dispatchErrors;
      applyDispatchFailure("markNotificationRead", GONE, [NOTIFICATION]);
      expect(store().dispatchErrors).toBe(before);
      expect(store().lastDispatchFailure).toBeNull();
      expect(err).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
      warn.mockRestore();
    }
  });
});
