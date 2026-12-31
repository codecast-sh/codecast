import { expect, test } from "bun:test";
import { placementScope, poolChoices, teamMachines } from "./routingPool";

const member = (device_id: string, team = "a") => ({ device_id, online: true, routing_pool: { team, name: "Workers" } });
const rows = [member("one"), member("two"), member("three", "b"), { ...member("reserved"), reserved_for: "records" }, { ...member("line"), line_host: true }];

test("the current machine remains visible across teams without merging their pools", () => {
  expect(teamMachines(rows, "a", ["three"]).map(d => d.device_id)).toEqual(["one", "two", "three", "reserved", "line"]);
  expect(teamMachines(rows, null)).toEqual([]);
  expect(poolChoices(rows)).toHaveLength(2);
  // A line host is the team's, but no pool sends a session there.
  expect(poolChoices(rows)[0]!.members.map(d => d.device_id)).toEqual(["one", "two"]);
});

test("a pool spreads picks across healthy hosts and skips the source of a move", () => {
  const machines = teamMachines(rows, "a");
  const [group] = poolChoices(machines);
  expect(group!.pick(() => 0).device_id).toBe("one");
  expect(group!.pick(() => 0.99).device_id).toBe("two");
  expect(poolChoices(machines, undefined, "one")[0]!.members).toEqual([member("two")]);
  const loads = new Map([["one", { busy: true, tight: false, freeGb: 20 }]]);
  expect(poolChoices(machines, loads)[0]!.pick(() => 0).device_id).toBe("two");
});

test("shared devices appear in each team that offered them and stay out of personal work", () => {
  const shared = [{ device_id: "shared", bot_name: null, team_id: "a", routing_teams: ["a", "b"] }];
  expect(teamMachines(shared, "b")).toEqual(shared);
  expect(teamMachines(shared, "c")).toEqual([]);
  expect(teamMachines(shared, null)).toEqual([]);
});

test("a pooled session stays in its team's pool; any other never enters another team's", () => {
  const work = { team: "a", name: "Work" };
  const rows = [
    { device_id: "w1", routing_pool: work }, { device_id: "w2", routing_pool: work }, { device_id: "held", routing_pool: work, reserved_for: "records" },
    { device_id: "b1", routing_pool: { team: "b", name: "Work" } }, { device_id: "free" },
  ];
  expect(placementScope(rows, "w1", "a")).toEqual({ pool: work, eligible: ["w1", "w2"], elsewhere: ["b1"] });
  expect(placementScope(rows, "free", "a")).toEqual({ pool: null, eligible: ["w1", "w2", "free"], elsewhere: ["w1", "w2", "held", "b1"] });
  // Named for another team's session: allowed there, and its fallback stays off team a's machines.
  expect(placementScope(rows, "w1", "b")).toMatchObject({ pool: null, eligible: ["b1", "free"] });
});

test("a CLI release that puts every machine below the minimum version leaves the pool whole", () => {
  const behind = [member("one"), member("two")].map((d) => ({ ...d, update_required: true }));
  expect(poolChoices(behind)[0]!.members).toHaveLength(2);
  expect(placementScope(behind, "one", "a").eligible).toEqual(["one", "two"]);
});
