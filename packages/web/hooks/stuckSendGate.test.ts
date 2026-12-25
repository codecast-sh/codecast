import { describe, expect, it } from "bun:test";
import { queuedToStartIn, sendHeldIn } from "./useSyncPendingPermissions";

// The composer's stuck-send banner (and the resume or restart it leads to)
// stays down while the session waits in the work queue: read off the row every
// viewer holds, the inbox row first, else the opened conversation's.
describe("queuedToStartIn", () => {
  it("reads the inbox row, a second owner's included", () => {
    expect(queuedToStartIn({ sessions: { c: { start_queue_key: 9e15 } }, conversations: {} }, "c")).toBe(true);
  });

  it("falls back to the opened conversation's row", () => {
    expect(queuedToStartIn({ sessions: {}, conversations: { c: { start_queue_key: 9e15 } } }, "c")).toBe(true);
  });

  it("is off once the row says null, and for a row it knows nothing of", () => {
    expect(queuedToStartIn({ sessions: { c: { start_queue_key: null } }, conversations: { c: { start_queue_key: 9e15 } } }, "c")).toBe(false);
    expect(queuedToStartIn({ sessions: {}, conversations: {} }, "c")).toBe(false);
    expect(queuedToStartIn({ sessions: { c: {} }, conversations: {} }, "c")).toBe(false);
  });
});

describe("sendHeldIn", () => {
  it("is on while a screen holds the message, and off once it clears", () => {
    const held = "agy is signed out on this machine (Build Box 2)";
    expect(sendHeldIn({ sessions: { c: { send_held: held } }, conversations: {} }, "c")).toBe(true);
    expect(sendHeldIn({ sessions: {}, conversations: { c: { send_held: held } } }, "c")).toBe(true);
    expect(sendHeldIn({ sessions: { c: { send_held: null } }, conversations: { c: { send_held: held } } }, "c")).toBe(false);
    expect(sendHeldIn({ sessions: {}, conversations: {} }, "c")).toBe(false);
  });
});
