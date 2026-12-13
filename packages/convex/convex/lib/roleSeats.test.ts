import { describe, expect, test } from "bun:test";
import { pastSeatsFromLog } from "./roleSeats";

const seat = (id: string) => ({ conversation_id: id, short_id: id.slice(0, 7) });
// The shapes the log holds: a first provision, then fresh restarts from Settings.
const provision = (id: string, at: number) => ({ kind: "adopt", created_at: at, before: { standing_session: null }, after: { standing_session: seat(id) } });
const restart = (from: string, to: string, at: number) => ({
  kind: "adopt", created_at: at,
  before: { standing_session: seat(from) }, after: { standing_session: seat(to) },
  effects: { restarted_fresh: { previous: seat(from) }, seat: seat(to) },
});

describe("pastSeatsFromLog", () => {
  test("lists every earlier seat newest first with when it held the role", () => {
    const rows = [restart("c3", "c4", 400), { kind: "role_edit", created_at: 350 }, restart("c2", "c3", 300), restart("c1", "c2", 200), provision("c1", 100)];
    expect(pastSeatsFromLog(rows, "c4")).toEqual([
      { conversation_id: "c3", seated_at: 300, left_at: 400 },
      { conversation_id: "c2", seated_at: 200, left_at: 300 },
      { conversation_id: "c1", seated_at: 100, left_at: 200 },
    ]);
  });

  test("a restart row that names only the stepping-down seat still counts it", () => {
    const rows = [{ kind: "adopt", created_at: 200, before: { standing_session: seat("c1") }, effects: { restarted_fresh: { previous: seat("c1") } } }];
    expect(pastSeatsFromLog(rows, "c2")).toEqual([{ conversation_id: "c1", left_at: 200 }]);
  });

  test("a seat that came back is not listed as past while it holds the role", () => {
    const rows = [provision("c1", 100), restart("c1", "c2", 200), restart("c2", "c1", 300)];
    expect(pastSeatsFromLog(rows, "c1")).toEqual([{ conversation_id: "c2", seated_at: 200, left_at: 300 }]);
  });

  test("falls back to the role's recorded predecessor when the log has none", () => {
    expect(pastSeatsFromLog([], "c2", "c1")).toEqual([{ conversation_id: "c1" }]);
    expect(pastSeatsFromLog([], "c1", null)).toEqual([]);
  });
});
