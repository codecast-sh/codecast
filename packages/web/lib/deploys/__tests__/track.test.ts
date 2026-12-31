import { expect, test } from "bun:test";
import { bySession, laneOf, stationOfChange } from "../track";

const run = (over: object = {}) => ({ pr: null, node_statuses: [], current_node_id: null, track: "direct", ...over }) as any;
const at = (over: object, kind: string, marks: string[]) => stationOfChange(run(over), { kind, state: "running" } as any, marks as any);

test("a change in the merge line, or landing, stands at the merge line whatever its steps say", () => {
  expect(at({}, "line", ["active", "idle"])).toBe("land");
  expect(at({ current_node_id: "land__fix_conflict" }, "moving", ["done", "active"])).toBe("land");
});

test("a change back with its session stands at Fix", () => {
  expect(at({ current_node_id: "checks_fix" }, "moving", ["failed", "idle"])).toBe("fix");
});

test("every kind of status has a lane, and only what waits on nobody is moving", () => {
  expect(["failed", "stalled", "person", "limit"].map((kind) => laneOf({ kind } as any))).toEqual(["stuck", "stuck", "stuck", "stuck"]);
  expect(["moving", "line", "reading"].map((kind) => laneOf({ kind } as any))).toEqual(["moving", "moving", "moving"]);
  expect(laneOf({ kind: "held" } as any)).toBe("parked");
  expect(laneOf({ kind: "unknown" } as any)).toBe("unknown");
});

test("changes gather under their session, the largest first; ones with no session stay apart", () => {
  const out = bySession([["a", null], ["b", "s1"], ["c", null], ["d", "s1"]] as const, (x) => x[1]);
  expect(out.map((g) => [g.session, g.items.map((x) => x[0]).join("")])).toEqual([["s1", "bd"], [null, "a"], [null, "c"]]);
});
