import { expect, test } from "bun:test";
import { listedMachines } from "./cloudPlacement";

const now = 1_800_000_000_000;
const base = { online: true, last_seen: now, platform: "linux", is_remote: true };
const mac = { ...base, device_id: "mac", platform: "darwin", is_remote: false, reserved_for: "My own work" };
const cloud = { ...base, device_id: "cloud" };
const line = { ...base, device_id: "line", line_host: true };
const ci = { ...base, device_id: "ci", reserved_for: "ci: codecast pool" };
const union = { ...base, device_id: "union", reserved_for: "Nightly backups" };
const roster = [mac, cloud, line, ci, union];

test("everyday choices exclude CI and line workers; a machine reserved for another job can still be named", () => {
  expect(listedMachines(roster, null, now).map(d => d.device_id)).toEqual(["mac", "cloud", "union"]);
});

test("a session's current and moving workers remain visible", () => {
  expect(listedMachines(roster, ["line", "ci"], now).map(d => d.device_id)).toEqual(["mac", "cloud", "line", "ci", "union"]);
});

test("machine names do not decide whether a host is infrastructure", () => {
  expect(listedMachines([{ ...cloud, label: "union-line-99" }], null, now)).toHaveLength(1);
});
