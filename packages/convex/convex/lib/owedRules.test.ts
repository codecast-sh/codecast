import { describe, expect, test } from "bun:test";
import { ASK_AFTER_MS, PERSON_AFTER_MS, SESSION_WAIT_MS, nextOwedMove, noRestartOn, personIsDue, type OwedFacts } from "./owedRules";

const NOW = 1_800_000_000_000;
const GB = 1024 ** 3;
const usage = (percent: number) => ({ weekly: { percent, resets_at: NOW + 86_400_000 }, fetched_at: NOW });
const facts = (over: Partial<OwedFacts> = {}): OwedFacts => ({ now: NOW, since: NOW - ASK_AFTER_MS, then: null, restarts: 0, blockers: [], machine: null, machine_gone: false, session: true, ...over });

describe("nextOwedMove", () => {
  test("a run cancelled for room restarts once its machine can take it, and only once", () => {
    expect(nextOwedMove(facts({ then: "requeue" }))).toEqual({ do: "restart" });
    expect(nextOwedMove(facts({ then: "requeue", restarts: 1 })).do).toBe("ask");
  });
  test("a blocker on the task holds it, whatever was said at the cancel", () => {
    expect(nextOwedMove(facts({ then: "requeue", blockers: ["ct-1", "sd-2"] }))).toEqual({ do: "wait", step: "blocked", why: "Waits for ct-1, sd-2" });
  });
  test("a machine that cannot take it now is waited for, however long; one that is gone is not", () => {
    const full = { then: "requeue" as const, machine: "Worker 7 has 20 GB of free disk, a run needs 25" };
    for (const since of [NOW, NOW - 61 * 60_000, NOW - 48 * 3_600_000]) expect(nextOwedMove(facts({ ...full, since }))).toMatchObject({ do: "wait", step: "restart" });
    expect(nextOwedMove(facts({ ...full, since: NOW - 48 * 3_600_000, machine: null }))).toEqual({ do: "restart" });
    expect(nextOwedMove(facts({ ...full, machine_gone: true })).do).toBe("ask");
  });
  test("its session gets time to act before it is asked", () => {
    expect(nextOwedMove(facts({ then: "unsaid", since: NOW }))).toMatchObject({ do: "wait", step: "session" });
    expect(nextOwedMove(facts({ then: "unsaid", since: NOW - ASK_AFTER_MS })).do).toBe("ask");
  });
  test("a cancel that said nothing never restarts by itself: its session is asked once", () => {
    expect(nextOwedMove(facts({ then: "unsaid" })).do).toBe("ask");
    expect(nextOwedMove(facts({ then: "unsaid", asked_at: NOW - 1000 }))).toMatchObject({ do: "wait", step: "session" });
  });
  test("no session, or one that did nothing for two hours: one new session, never a second", () => {
    expect(nextOwedMove(facts({ session: false })).do).toBe("take_over");
    expect(nextOwedMove(facts({ out_of_usage: true })).do).toBe("take_over");
    expect(nextOwedMove(facts({ out_of_usage: true, asked_at: NOW - 1000 })).do).toBe("take_over");
    expect(nextOwedMove(facts({ out_of_usage: true, since: NOW })).do).toBe("wait");
    expect(nextOwedMove(facts({ out_of_usage: true, asked_at: NOW - 1000, took_over: true }))).toMatchObject({ do: "wait", decides: true });
    expect(nextOwedMove(facts({ asked_at: NOW - SESSION_WAIT_MS })).do).toBe("take_over");
    expect(nextOwedMove(facts({ asked_at: NOW - SESSION_WAIT_MS, took_over: true }))).toMatchObject({ do: "wait", step: "takeover", decides: true });
    expect(nextOwedMove(facts({ asked_at: NOW - 1000, took_over: true }))).toEqual({ do: "wait", step: "takeover", why: "A new session has it" });
    expect(nextOwedMove(facts({ session: false, took_over: true }))).toMatchObject({ do: "wait", step: "takeover", decides: true });
  });
  test("a stop for the length of the line alone goes back in line once, when nobody took it up, before any new session or person", () => {
    const long = { waited_out: true };
    // Its session is asked first, as after any stop.
    expect(nextOwedMove(facts(long)).do).toBe("ask");
    for (const alone of [{ session: false }, { out_of_usage: true }, { asked_at: NOW - SESSION_WAIT_MS }, { asked_at: NOW - 1000, out_of_usage: true, took_over: true }]) {
      expect(nextOwedMove(facts({ ...long, ...alone }))).toEqual({ do: "restart" });
      expect(nextOwedMove(facts({ ...long, ...alone, machine: "Worker 7 is offline" }))).toMatchObject({ do: "wait", step: "restart" });
      const other = nextOwedMove(facts(alone));
      const late = { ...alone, since: NOW - PERSON_AFTER_MS };
      expect(nextOwedMove(facts({ ...long, ...late, machine: "Worker 7 is reserved" }))).toEqual(nextOwedMove(facts(late)));
      expect(nextOwedMove(facts({ ...long, ...alone, restarts: 1 }))).toEqual(other);
      expect(nextOwedMove(facts({ ...long, ...alone, machine: "gone", machine_gone: true }))).toEqual(other);
    }
  });
});

describe("noRestartOn", () => {
  const device = { device_id: "w7", last_seen: NOW, label: "Worker 7" };
  const sample = { at: NOW, memoryTotal: 64 * GB, memoryAvailable: 32 * GB, pressure: "normal" as const, load1: 2, logicalCpus: 8, diskFreeBytes: 60 * GB };
  test("a machine with room takes it", () => expect(noRestartOn(device, sample, NOW)).toBeNull());
  test("reserved, held, offline, short of disk or not reporting it: no start", () => {
    expect(noRestartOn({ ...device, reserved_for: "records" }, sample, NOW)).toContain("reserved");
    // A note on its state is answered by its readings.
    expect(noRestartOn({ ...device, reserved_for: "short of memory, new runs elsewhere" }, sample, NOW)).toBeNull();
    expect(noRestartOn({ ...device, reserved_for: "short of memory, new runs elsewhere" }, { ...sample, memoryAvailable: 1 }, NOW)).toContain("memory");
    expect(noRestartOn({ ...device, line_hold: { why: "load over 6" } }, sample, NOW)).toContain("load over 6");
    expect(noRestartOn({ ...device, last_seen: NOW - 3_600_000 }, sample, NOW)).toContain("offline");
    expect(noRestartOn(device, { ...sample, diskFreeBytes: 20 * GB }, NOW)).toContain("20 GB");
    expect(noRestartOn(device, { ...sample, diskFreeBytes: undefined }, NOW)).toContain("free disk");
    expect(noRestartOn(null, sample, NOW)).toContain("no longer connected");
  });
  test("a run stopped for room stays off its machine while the shortage it was set aside for lasts, and restarts once it is over", () => {
    const move = (reserved_for: string, over: object = {}, on: object = {}) => nextOwedMove(facts({ then: "requeue", machine: noRestartOn({ ...device, reserved_for, ...on }, { ...sample, ...over }, NOW) }));
    const load = "load too high, new runs elsewhere until it is under 24";
    for (const over of [{ load1: 40 }, { load1: undefined }]) expect(move(load, over)).toMatchObject({ do: "wait", step: "restart" });
    expect(move(load)).toEqual({ do: "restart" });
    // Enough disk for a run, and not yet what a first start asks of a machine set aside for its disk.
    expect(move("short of disk, new runs elsewhere", { diskFreeBytes: 30 * GB })).toMatchObject({ do: "wait", step: "restart" });
    expect(move("short of disk, new runs elsewhere")).toEqual({ do: "restart" });
    // Starts there stay apart, whatever its note says.
    expect(move(load, {}, { queue_started_at: NOW - 1000 })).toMatchObject({ do: "wait", step: "restart" });
  });
  test("a note that an account ran out is answered by its usage, never by a calm machine", () => {
    const noted = (codex_usage?: any) => noRestartOn({ ...device, reserved_for: "its Codex account is used up, new runs elsewhere", codex_usage }, sample, NOW);
    expect(noted()).toContain("used up");
    expect(noted(usage(100))).toContain("used up");
    expect(noted(usage(20))).toBeNull();
  });
});

test("the person hears once, after four hours, and not while something holds the change", () => {
  const due = { now: NOW, since: NOW - PERSON_AFTER_MS, blockers: [] };
  expect(personIsDue(due)).toBe(true);
  expect(personIsDue({ ...due, told_at: NOW })).toBe(false);
  expect(personIsDue({ ...due, blockers: ["ct-1"] })).toBe(false);
  expect(personIsDue({ ...due, since: NOW - 1000 })).toBe(false);
});
