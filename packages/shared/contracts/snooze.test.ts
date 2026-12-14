import { describe, expect, test } from "bun:test";
import { SNOOZE_CHOICES, SNOOZE_DEFAULT_HOUR, snoozeAt, snoozeAtLabel, snoozeChoices, snoozeDay, snoozeUntil } from "./snooze";
import { rowLiveDeadlines, placeProjectableRow, projectInbox } from "./inboxPlacement";

const now = 1_800_000_000_000;
const row = { _id: "session", status: "active", updated_at: now - 40 * 86400_000, message_count: 10, is_idle: true, agent_status: "done", inbox_snoozed_until: now + 60_000 };

describe("session snooze", () => {
  test("calendar day, week, and month choices preserve local time", () => {
    const start = new Date(2026, 0, 31, 14, 20).getTime();
    for (const [key, month, day] of [["1", 1, 1], ["3", 1, 3], ["w", 1, 7], ["m", 1, 28]] as const) {
      const until = new Date(snoozeUntil(key, start));
      expect([until.getMonth(), until.getDate(), until.getHours(), until.getMinutes()]).toEqual([month, day, 14, 20]);
    }
  });

  test("a menu lists every choice once, in order, with its wake time", () => {
    const start = new Date(2026, 0, 31, 14, 20).getTime();
    const menu = snoozeChoices(start);
    expect(menu.map((c) => c.label)).toEqual(SNOOZE_CHOICES.map((c) => c.label));
    for (const c of menu) expect(c.until).toBe(snoozeUntil(c.key, start));
  });

  test("a picked day wakes at 9 AM local, or at the time given", () => {
    expect(snoozeAt("2026-12-20")).toBe(new Date(2026, 11, 20, SNOOZE_DEFAULT_HOUR, 0).getTime());
    expect(snoozeAt("2026-12-20", "")).toBe(new Date(2026, 11, 20, 9, 0).getTime());
    expect(snoozeAt("2026-12-20", "15:30")).toBe(new Date(2026, 11, 20, 15, 30).getTime());
    expect(snoozeDay(snoozeAt("2026-02-03", "0:05")!)).toBe("2026-02-03");
  });

  test("a malformed or impossible pick is null", () => {
    for (const [d, t] of [["2026-02-30", null], ["12/20/2026", null], ["", null], ["2026-12-20", "25:00"], ["2026-12-20", "noon"]] as const) {
      expect(snoozeAt(d, t)).toBeNull();
    }
  });

  test("a pick's label names the day and the time", () => {
    const now = new Date(2026, 11, 13, 10).getTime();
    expect(snoozeAtLabel(new Date(2026, 11, 15, 9).getTime(), now)).toBe("Tue, Dec 15, 9 AM");
    expect(snoozeAtLabel(new Date(2027, 0, 4, 14, 30).getTime(), now)).toBe("Mon, Jan 4, 2027, 2:30 PM");
  });

  test("snooze wins over running, done, dormant, questions, and pins", () => {
    for (const agent_status of ["working", "done", "dormant", "permission_blocked", "stopped"]) {
      expect(placeProjectableRow({ ...row, agent_status, inbox_pinned_at: 1 }, true, now)).toEqual({ bucket: "snoozed", work_state: "dormant" });
    }
  });

  test("expiry returns to Needs You even with an old verdict or question", () => {
    for (const agent_status of ["working", "done", "dormant", "permission_blocked"]) {
      expect(placeProjectableRow({ ...row, agent_status }, true, row.inbox_snoozed_until)).toEqual({ bucket: "needs_input", work_state: "needs_input" });
    }
  });

  test("snoozed and due sessions stay in the working set beyond thirty days", () => {
    for (const time of [now, now + 90 * 86400_000]) {
      const result = projectInbox([row], time);
      expect(result.placements.get("session")?.below_fold).toBe(false);
      expect(result.placements.get("session")?.bucket).toBe(time === now ? "snoozed" : "needs_input");
    }
    expect(rowLiveDeadlines(row)).toContain(row.inbox_snoozed_until);
  });

  test("kill and stash remain deliberate overrides after their snooze stamp is cleared", () => {
    expect(placeProjectableRow({ ...row, inbox_snoozed_until: null, inbox_dismissed_at: now, inbox_killed_at: now }, true, now).bucket).toBe("dismissed");
    expect(placeProjectableRow({ ...row, inbox_snoozed_until: null, inbox_stashed_at: now }, true, now).bucket).toBe("stashed");
  });
});
