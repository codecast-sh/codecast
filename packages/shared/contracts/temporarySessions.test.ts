import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n/translate";
import { graceLine, isPrivateForTemporary, limitLabel, permanentNotice, spanLabel, temporaryExpiresAt, temporaryStateLine } from "./temporarySessions";

const t = createTranslator("en");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("temporary session contract", () => {
  test("a countdown rounds up under an hour and down from an hour, so it never promises more time than is left", () => {
    expect(spanLabel(t, 0)).toBe("1 minute");
    expect(spanLabel(t, 1)).toBe("1 minute");
    expect(spanLabel(t, 61_000)).toBe("2 minutes");
    expect(spanLabel(t, HOUR - 1)).toBe("59 minutes");
    expect(spanLabel(t, HOUR)).toBe("1 hour");
    expect(spanLabel(t, HOUR + 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR - 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR)).toBe("2 hours");
    expect(spanLabel(t, DAY - 1)).toBe("23 hours");
    expect(spanLabel(t, DAY)).toBe("1 day");
    expect(spanLabel(t, 3 * DAY + HOUR)).toBe("3 days");
    expect(spanLabel(t, -5)).toBe("1 minute");
  });

  test("a limit reads as the person set it", () => {
    expect(limitLabel(t, 15 * MIN)).toBe("15 minutes");
    expect(limitLabel(t, HOUR)).toBe("1 hour");
    expect(limitLabel(t, 4 * HOUR)).toBe("4 hours");
    expect(limitLabel(t, 90 * MIN)).toBe("90 minutes");
    expect(limitLabel(t, 7 * DAY)).toBe("7 days");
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

  test("an active countdown never passes the idle limit, even with the clock a minute behind (a message just arrived under the 1-hour default)", () => {
    const sent = 1_000_000;
    // The clock still reads 45s before the message: the expiry is a limit and 45s away, which is over the limit.
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent - 45_000)).toBe("Expires in 1 hour");
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent + 30_000)).toBe("Expires in 59 minutes");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent - 45_000, 4 * HOUR)).toBe("Expires in 4 hours");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent + 60_000, 4 * HOUR)).toBe("Expires in 3 hours");
  });

  test("the cap is what keeps a short limit from reading over itself: a 15-minute limit with the clock 45s behind says 15 minutes, not 16", () => {
    const sent = 2_000_000;
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent - 45_000, 15 * MIN)).toBe("Expires in 15 minutes");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 30_000, 15 * MIN)).toBe("Expires in 15 minutes");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 5 * MIN, 15 * MIN)).toBe("Expires in 10 minutes");
  });

  test("a fresh deletion reads a day at most, and the last minutes of it round the way a countdown does", () => {
    const now = 5_000_000;
    expect(graceLine(t, now + DAY + 45_000, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, now + DAY - 1, now)).toBe("Deleted in 23 hours");
    expect(graceLine(t, now + 90 * MIN, now)).toBe("Deleted in 1 hour");
    expect(graceLine(t, now + 20 * MIN, now)).toBe("Deleted in 20 minutes");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: now + 2 * DAY }, 0, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, undefined, now)).toBe("Deleted in 1 minute");
  });

  test("only a session the team cannot read is offered Make temporary", () => {
    expect(isPrivateForTemporary({})).toBe(true);
    expect(isPrivateForTemporary({ is_private: true, team_visibility: "private", team_id: "t1" })).toBe(true);
    expect(isPrivateForTemporary({ is_private: false, team_id: "t1" })).toBe(false);
    expect(isPrivateForTemporary({ is_private: true, team_visibility: "summary", team_id: "t1" })).toBe(false);
    expect(isPrivateForTemporary({ team_visibility: "full" })).toBe(false);
    expect(isPrivateForTemporary({ is_private: false })).toBe(true);
    expect(isPrivateForTemporary(undefined)).toBe(false);
  });

  test("each reason a session turned ordinary has its own line, and an unknown one a generic line", () => {
    const reasons = ["subagent", "child_session", "fork", "task", "plan", "doc", "decision", "page", "share", "commit", "kept"];
    const lines = reasons.map((r) => permanentNotice(t, r));
    expect(new Set(lines).size).toBe(reasons.length);
    for (const line of lines) expect(line).toStartWith("Kept: ");
    expect(permanentNotice(t, "something-new")).toBe("Kept: something outside it now points at it, so it no longer expires.");
    expect(permanentNotice(t, undefined)).toBe(permanentNotice(t, "something-new"));
    // The person's own Keep is not something that points at the session.
    expect(permanentNotice(t, "kept")).toBe("Kept: you chose to keep it, so it no longer expires.");
  });
});
