// The Shepherd line's states and the small rules under the wake.
import { describe, expect, test } from "bun:test";
import { shepherdLine } from "./taskShepherdLine";
import { TASK_WAKES_PER_HOUR, delivered, limitFreeAt, liveStamps, settledRow, withWait, MAX_WAITS } from "./taskShepherdWake";

const NOW = 10_000_000;
const row = (extra: Record<string, unknown> = {}) => ({ enabled: true, waits: [], ...extra }) as any;
const wait = (at: number, extra: Record<string, unknown> = {}) => ({ reason: "comment", at, ...extra }) as any;

describe("the line", () => {
  test("off, idle, waiting", () => {
    expect(shepherdLine(row({ enabled: false }), null, [], NOW).state).toBe("off");
    expect(shepherdLine(row(), { status: "scheduled" } as any, [], NOW)).toMatchObject({ state: "idle", waiting: 0, per_hour: TASK_WAKES_PER_HOUR });
    expect(shepherdLine(row({ waits: [wait(NOW - 5)] }), { status: "scheduled" } as any, [], NOW)).toMatchObject({ state: "waiting", waiting: 1 });
  });

  test("sent while the trigger holds it unread, told once a run claimed it", () => {
    const sent = row({ sent_at: NOW - 100, waits: [wait(NOW - 200)] });
    expect(shepherdLine(sent, { status: "scheduled", run_at: NOW - 100 } as any, [], NOW).state).toBe("sent");
    expect(shepherdLine(sent, { status: "scheduled", last_run_at: NOW - 50 } as any, [], NOW)).toMatchObject({ state: "told", waiting: 0 });
  });

  test("a comment after the message that was heard is waiting again", () => {
    const heard = row({ sent_at: NOW - 100, waits: [wait(NOW - 200), wait(NOW - 10)] });
    expect(shepherdLine(heard, { status: "scheduled", last_run_at: NOW - 50 } as any, [], NOW)).toMatchObject({ state: "waiting", waiting: 1 });
  });

  test("paused shows what is kept; the limit shows when the next one goes", () => {
    expect(shepherdLine(row({ waits: [wait(1), wait(2)] }), { status: "paused" } as any, [], NOW)).toMatchObject({ state: "paused", waiting: 2 });
    const stamps = Array.from({ length: TASK_WAKES_PER_HOUR }, (_, i) => NOW - 1_000_000 + i);
    const line = shepherdLine(row({ waits: [wait(NOW - 5)] }), { status: "scheduled" } as any, stamps, NOW);
    expect(line).toMatchObject({ state: "limited", per_hour: 6 });
    expect(line.limited_until).toBe(stamps[0] + 3_600_000);
  });

  test("what is kept is a short list of who, where, what and why, with the comment's id, and what a read message carried is not on it", () => {
    const kept = [{ at: NOW - 500, why: "unnamed", where: "linear", who: "mia", comment_id: "c1" }, { at: NOW - 20, why: "role", where: "github", who: "rando", reason: "edited", detail: "title" }];
    expect(shepherdLine(row({ kept }), { status: "scheduled" } as any, [], NOW).kept).toEqual([{ who: "mia", where: "linear", what: "comment", why: "unnamed", comment_id: "c1" }, { who: "rando", where: "github", what: "edited", why: "role" }]);
    expect(shepherdLine(row({ kept: [] }), null, [], NOW).kept).toBeUndefined();
    const sent = row({ kept, sent_at: NOW - 100 });
    expect(shepherdLine(sent, { status: "scheduled", last_run_at: NOW - 50 } as any, [], NOW).kept).toEqual([{ who: "rando", where: "github", what: "edited", why: "role" }]);
  });
});

describe("waits, stamps and a message that was never read", () => {
  test("a comment is one wait, a reason once, oldest first, and the oldest go past the cap", () => {
    expect(withWait([wait(1, { comment_id: "a" })], wait(2, { comment_id: "a" })).waits.length).toBe(1);
    expect(withWait([{ reason: "edited", at: 1, detail: "title" }] as any, { reason: "edited", at: 5, detail: "title" } as any).waits.length).toBe(1);
    const many = Array.from({ length: MAX_WAITS }, (_, i) => wait(i, { comment_id: `c${i}` }));
    const next = withWait(many, wait(MAX_WAITS, { comment_id: "new" }));
    expect(next).toMatchObject({ cut: 1 });
    expect(next.waits[0].comment_id).toBe("c1");
  });

  test("six messages in the hour close it until the oldest leaves", () => {
    const stamps = liveStamps([{ wake_stamps: [NOW - 3_700_000, NOW - 600, NOW - 500] }, { wake_stamps: [NOW - 500, NOW - 400] }] as any, NOW);
    expect(stamps).toEqual([NOW - 600, NOW - 500, NOW - 400]);
    expect(limitFreeAt(stamps)).toBeNull();
    const full = [1, 2, 3, 4, 5, 6].map((i) => NOW - 4000 + i);
    expect(limitFreeAt(full)).toBe(full[0] + 3_600_000);
  });

  test("a message nobody read is owed again, a heard one is told, a held one is left", () => {
    const sent = row({ sent_at: 100, waits: [wait(50), wait(150)] });
    expect(delivered(sent, { last_run_at: 120 } as any)).toBe(true);
    expect(settledRow(sent, { status: "scheduled", last_run_at: 120 } as any)).toMatchObject({ told_at: 100, sent_at: undefined, waits: [wait(150)] });
    // What was kept and reached us before the message went out is told with it; later is still kept.
    const withKept = row({ sent_at: 100, kept: [{ at: 90, why: "role", where: "github" }, { at: 130, why: "role", where: "github" }] });
    expect(settledRow(withKept, { status: "scheduled", last_run_at: 120 } as any)?.kept).toEqual([{ at: 130, why: "role", where: "github" }]);
    expect(settledRow(sent, { status: "scheduled", run_at: 100 } as any)).toBeNull();
    expect(settledRow(sent, { status: "scheduled" } as any)).toEqual({ sent_at: undefined });
    expect(settledRow(sent, { status: "paused" } as any)).toEqual({ sent_at: undefined });
  });
});
