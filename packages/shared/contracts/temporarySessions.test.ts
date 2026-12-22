import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n/translate";
import { permanentNotice, spanLabel, temporaryExpiresAt, temporaryStateLine } from "./temporarySessions";

const t = createTranslator("en");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("temporary session contract", () => {
  test("a span rounds up, so a countdown never reads zero before it ends", () => {
    expect(spanLabel(t, 0)).toBe("1 minute");
    expect(spanLabel(t, 1)).toBe("1 minute");
    expect(spanLabel(t, 61_000)).toBe("2 minutes");
    expect(spanLabel(t, HOUR)).toBe("1 hour");
    expect(spanLabel(t, HOUR + 1)).toBe("2 hours");
    expect(spanLabel(t, 3 * DAY)).toBe("3 days");
    expect(spanLabel(t, -5)).toBe("1 minute");
  });

  test("an active session expires one idle limit after its last activity, never before it was made", () => {
    expect(temporaryExpiresAt(1000, 500, HOUR)).toBe(1000 + HOUR);
    expect(temporaryExpiresAt(undefined, 500, HOUR)).toBe(500 + HOUR);
    expect(temporaryExpiresAt(100, 500, HOUR)).toBe(500 + HOUR);
  });

  test("the state line counts down to expiry or to deletion, and a notice has none", () => {
    expect(temporaryStateLine(t, { phase: "active" }, 10 * MIN, 0)).toBe("Expires in 10 minutes");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: 3 * HOUR }, 0, 0)).toBe("Deleted in 3 hours");
    expect(temporaryStateLine(t, { phase: "permanent" }, 0, 0)).toBeNull();
  });

  test("each reason a session turned ordinary has its own line, and an unknown one a generic line", () => {
    const reasons = ["subagent", "child_session", "fork", "task", "plan", "doc", "decision", "page", "share", "commit"];
    const lines = reasons.map((r) => permanentNotice(t, r));
    expect(new Set(lines).size).toBe(reasons.length);
    for (const line of lines) expect(line).toStartWith("Kept: ");
    expect(permanentNotice(t, "something-new")).toBe("Kept: something outside it now points at it, so it no longer expires.");
    expect(permanentNotice(t, undefined)).toBe(permanentNotice(t, "something-new"));
  });
});
