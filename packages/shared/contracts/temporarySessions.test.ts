import { describe, expect, test } from "bun:test";
import { createTranslator } from "../i18n/translate";
import { graceLine, heldRev, isPrivateForTemporary, limitLabel, permanentNotice, sessionsExpiringSooner, shortSpanLabel, spanLabel, temporaryChipLine, temporaryComposerWords, temporaryDeleteWords, temporaryExpiresAt, temporaryStateLine } from "./temporarySessions";

const t = createTranslator("en");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("temporary session contract", () => {
  test("a countdown rounds down in every unit, so it never promises more time than is left", () => {
    expect(spanLabel(t, 0)).toBe("less than a minute");
    expect(spanLabel(t, 1)).toBe("less than a minute");
    expect(spanLabel(t, MIN - 1)).toBe("less than a minute");
    expect(spanLabel(t, MIN)).toBe("1 minute");
    expect(spanLabel(t, 61_000)).toBe("1 minute");
    expect(spanLabel(t, 2 * MIN - 1)).toBe("1 minute");
    expect(spanLabel(t, HOUR - 1)).toBe("59 minutes");
    expect(spanLabel(t, HOUR)).toBe("1 hour");
    expect(spanLabel(t, HOUR + 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR - 1)).toBe("1 hour");
    expect(spanLabel(t, 2 * HOUR)).toBe("2 hours");
    expect(spanLabel(t, DAY - 1)).toBe("23 hours");
    expect(spanLabel(t, DAY)).toBe("1 day");
    expect(spanLabel(t, 3 * DAY + HOUR)).toBe("3 days");
    expect(spanLabel(t, -5)).toBe("less than a minute");
  });

  test("the short countdown of a chip says the same time in the same rounding", () => {
    expect(shortSpanLabel(t, 0)).toBe("<1 min");
    expect(shortSpanLabel(t, MIN - 1)).toBe("<1 min");
    expect(shortSpanLabel(t, 14 * MIN + 59_000)).toBe("14 min");
    expect(shortSpanLabel(t, HOUR - 1)).toBe("59 min");
    expect(shortSpanLabel(t, HOUR)).toBe("1 hr");
    expect(shortSpanLabel(t, DAY - 1)).toBe("23 hr");
    expect(shortSpanLabel(t, DAY)).toBe("1 d");
    expect(shortSpanLabel(t, 3 * DAY + HOUR)).toBe("3 d");
    // Whatever it counts, the chip and the sentence never differ in what they promise.
    for (const ms of [MIN, 14 * MIN + 59_000, HOUR + 1, DAY - 1, 5 * DAY]) {
      const long = spanLabel(t, ms);
      const short = shortSpanLabel(t, ms);
      const n = (x: string) => Number(x.match(/\d+/)?.[0] ?? 0);
      expect(n(short)).toBe(n(long));
    }
  });

  test("the chip line says time left while it counts down and when it is deleted once it expired, and a notice has none", () => {
    expect(temporaryChipLine(t, { phase: "active" }, 14 * MIN + 20_000, 0)).toBe("14 min left");
    expect(temporaryChipLine(t, { phase: "active" }, 3 * HOUR, 0, 4 * HOUR)).toBe("3 hr left");
    expect(temporaryChipLine(t, { phase: "expired", delete_at: 23 * HOUR + 5 * MIN }, 0, 0)).toBe("Deleted in 23 hr");
    expect(temporaryChipLine(t, { phase: "expired", delete_at: 20 * MIN }, 0, 0)).toBe("Deleted in 20 min");
    expect(temporaryChipLine(t, { phase: "permanent" }, 0, 0)).toBeNull();
    // Under the idle limit however far behind the clock is, as the sentence is.
    expect(temporaryChipLine(t, { phase: "active" }, HOUR + 45_000, 0, HOUR)).toBe("1 hr left");
    // Never longer than the sentence's own time: a chip of 22 characters fits a small phone's header at any text size.
    for (const line of [temporaryChipLine(t, { phase: "active" }, 59 * MIN, 0), temporaryChipLine(t, { phase: "expired", delete_at: 23 * HOUR }, 0, 0)]) expect((line ?? "").length).toBeLessThanOrEqual(18);
  });

  test("the switch and the menu row say when the session is deleted, from the person's own limit", () => {
    expect(temporaryDeleteWords(t, HOUR)).toBe("Delete after 1 hour idle");
    expect(temporaryDeleteWords(t, 4 * HOUR)).toBe("Delete after 4 hours idle");
    expect(temporaryDeleteWords(t, 15 * MIN)).toBe("Delete after 15 minutes idle");
    expect(temporaryDeleteWords(t, MIN)).toBe("Delete after 1 minute idle");
    expect(temporaryDeleteWords(t, 7 * DAY)).toBe("Delete after 7 days idle");
    expect(temporaryDeleteWords(t, DAY)).toBe("Delete after 1 day idle");
    // A setting that has not loaded says no number, and one that changed says the new one.
    expect(temporaryDeleteWords(t, undefined)).toBe("Delete after sitting idle");
    expect(temporaryDeleteWords(t, null)).toBe("Delete after sitting idle");
    expect(temporaryDeleteWords(t, HOUR)).not.toBe(temporaryDeleteWords(t, 4 * HOUR));
  });

  test("a session that expired says what sending does, and no other state says it", () => {
    expect(temporaryComposerWords(t, "expired")).toBe("Sending brings it back, still temporary");
    for (const phase of ["active", "permanent", "kept", undefined] as const) expect(temporaryComposerWords(t, phase)).toBeNull();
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
    expect(temporaryStateLine(t, { phase: "active" }, 10 * MIN, 0)).toBe("Expires in 10 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: 3 * HOUR }, 0, 0)).toBe("Deleted in 3 hours");
    expect(temporaryStateLine(t, { phase: "permanent" }, 0, 0)).toBeNull();
  });

  test("an active countdown never passes the idle limit, even with the clock a minute behind (a message just arrived under the 1-hour default)", () => {
    const sent = 1_000_000;
    // The clock still reads 45s before the message: the expiry is a limit and 45s away, which is over the limit.
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent - 45_000)).toBe("Expires in 1 hour, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + HOUR, sent + 30_000)).toBe("Expires in 59 minutes, deleted a day later");
    // The clock ticks every half minute, so it can be 30s behind: that only ever reads short.
    expect(temporaryStateLine(t, { phase: "active" }, sent + 10 * MIN, sent - 25_000)).toBe("Expires in 10 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent - 45_000, 4 * HOUR)).toBe("Expires in 4 hours, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 4 * HOUR, sent + 60_000, 4 * HOUR)).toBe("Expires in 3 hours, deleted a day later");
  });

  test("the cap is what keeps a short limit from reading over itself: a 15-minute limit with the clock 45s behind says 15 minutes, not 16, and 30s on says 14", () => {
    const sent = 2_000_000;
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent - 45_000, 15 * MIN)).toBe("Expires in 15 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 30_000, 15 * MIN)).toBe("Expires in 14 minutes, deleted a day later");
    expect(temporaryStateLine(t, { phase: "active" }, sent + 15 * MIN, sent + 5 * MIN, 15 * MIN)).toBe("Expires in 10 minutes, deleted a day later");
  });

  test("a fresh deletion reads a day at most, and the last minutes of it round the way a countdown does", () => {
    const now = 5_000_000;
    expect(graceLine(t, now + DAY + 45_000, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, now + DAY - 1, now)).toBe("Deleted in 23 hours");
    expect(graceLine(t, now + 90 * MIN, now)).toBe("Deleted in 1 hour");
    expect(graceLine(t, now + 20 * MIN, now)).toBe("Deleted in 20 minutes");
    expect(temporaryStateLine(t, { phase: "expired", delete_at: now + 2 * DAY }, 0, now)).toBe("Deleted in 1 day");
    expect(graceLine(t, undefined, now)).toBe("Deleted in less than a minute");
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

describe("the revision a press names", () => {
  test("the larger of the row's and the one the last answer carried, whichever holds it", () => {
    expect(heldRev({ rev: 4 }, 9)).toBe(9);
    expect(heldRev({ rev: 9 }, 4)).toBe(9);
    expect(heldRev({ rev: 4 }, undefined)).toBe(4);
    expect(heldRev(undefined, 6)).toBe(6);
    expect(heldRev({}, undefined)).toBeNull();
    expect(heldRev(null, undefined)).toBeNull();
  });
});

describe("a shorter idle limit and the running sessions", () => {
  const H = 3_600_000;
  const now = 10 * H;
  const run = (lastActive: number) => ({ phase: "active", created_at: lastActive - H, lastActive });
  test("counts the active sessions pulled to within the hour, the nearest named, and nothing for a limit that is not shorter", () => {
    // 11 minutes left under 1 hour (49 minutes idle), and 4 hours of idle left.
    const rows = [run(now - 49 * 60_000), run(now - 5 * 60_000), { ...run(now - 2 * H), phase: "kept" }, { ...run(now - 3 * 60_000), phase: "expired" }];
    expect(sessionsExpiringSooner(rows, H, 15 * 60_000, now)).toEqual({ count: 2, soonest: now - 34 * 60_000 });
    expect(sessionsExpiringSooner(rows, H, 4 * H, now)).toEqual({ count: 0, soonest: null });
    expect(sessionsExpiringSooner(rows, H, H, now)).toEqual({ count: 0, soonest: null });
    // A limit that still leaves a running session more than the hour (7 days to 1 day) asks nothing.
    expect(sessionsExpiringSooner([run(now - 60_000)], 7 * 24 * H, 24 * H, now)).toEqual({ count: 0, soonest: null });
  });
});
