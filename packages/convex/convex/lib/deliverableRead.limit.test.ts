import { describe, expect, test } from "bun:test";
import type { Id } from "../_generated/dataModel";
import { canDaemonSeePendingMessage } from "./deliverableRead";

// A Codex run that resumes its thread after a usage limit sends its frame into a conversation that still shows the
// limit banner. Only a safety block holds a message back: a limit banner does not, so the frame reaches the daemon.
const user = "u1" as Id<"users">;
const message = { from_user_id: user, status: "pending" };
const conv = (over: Record<string, unknown>) => ({ user_id: user, owner_device_id: "dev-1", ...over });

describe("delivery for a conversation that stands at a usage limit", () => {
  test("the daemon sees a pending message for it", () => {
    expect(canDaemonSeePendingMessage(message, conv({ pending_api_error_kind: "limit" }), user, "dev-1")).toBe(true);
  });

  test("a safety block still holds it", () => {
    expect(canDaemonSeePendingMessage(message, conv({ pending_api_error_kind: "safety" }), user, "dev-1")).toBe(false);
  });
});
