import { describe, expect, test } from "bun:test";
import { isRunLog } from "./inboxMembership";
import { shouldShowInInbox } from "./inboxProjection";

describe("an expired temporary session", () => {
  test("is held out of every list the way a run log is", () => {
    expect(isRunLog({ temporary_expired_at: 1_700_000_000_000 })).toBe(true);
    expect(shouldShowInInbox({ title: "A real title", status: "active", message_count: 4, temporary_expired_at: 1_700_000_000_000 } as any)).toBe(false);
  });

  test("an ordinary session, or one Kept, is not", () => {
    expect(isRunLog({})).toBe(false);
    expect(isRunLog({ temporary_expired_at: null })).toBe(false);
    expect(isRunLog({ temporary_expired_at: undefined })).toBe(false);
    expect(shouldShowInInbox({ title: "A real title", status: "active", message_count: 4 } as any)).toBe(true);
  });
});
