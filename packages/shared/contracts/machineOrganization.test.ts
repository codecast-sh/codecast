import { expect, test } from "bun:test";
import { everydayMachines, listedMachines } from "./cloudPlacement";

const now = 1_800_000_000_000;
const base = { online: true, last_seen: now, platform: "linux", is_remote: true };
const mac = { ...base, device_id: "mac", platform: "darwin", is_remote: false, reserved_for: "My own work" };
const cloud = { ...base, device_id: "cloud" };
const line = { ...base, device_id: "line", line_host: true };
const ci = { ...base, device_id: "ci", reserved_for: "ci: codecast pool" };
const union = { ...base, device_id: "union", reserved_for: "Union line" };
const roster = [mac, cloud, line, ci, union];

test("everyday choices exclude dedicated workers across teams, keeping personal reservations", () => {
  expect(everydayMachines(roster, null, now).map(d => d.device_id)).toEqual(["mac", "cloud"]);
});

test("a session's current and moving workers remain visible", () => {
  expect(everydayMachines(roster, ["line", "ci"], now).map(d => d.device_id)).toEqual(["mac", "cloud", "line", "ci"]);
});

test("a machine list holds every worker in service", () => {
  expect(listedMachines(roster, null, now)).toHaveLength(roster.length);
});

test("machine names do not decide whether a host is infrastructure", () => {
  expect(everydayMachines([{ ...cloud, label: "union-line-99" }], null, now)).toHaveLength(1);
});
