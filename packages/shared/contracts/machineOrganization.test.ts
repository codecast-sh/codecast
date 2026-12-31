import { expect, test } from "bun:test";
import { everydayMachines, listedMachines } from "./cloudPlacement";

const now = 1_800_000_000_000;
const base = { online: true, last_seen: now, platform: "linux", is_remote: true };
const mac = { ...base, device_id: "mac", platform: "darwin", is_remote: false, reserved_for: "My own work" };
const cloud = { ...base, device_id: "cloud" };
const line = { ...base, device_id: "line", line_host: true };
const ci = { ...base, device_id: "ci", reserved_for: "ci: codecast pool" };
const union = { ...base, device_id: "union", reserved_for: "Nightly backups" };
const runner = { ...base, device_id: "runner", reserved_for: "Union CI (own CI runner, fourth machine)" };
const roster = [mac, cloud, line, ci, union, runner];

test("everyday choices exclude CI and line workers; a machine reserved for another job can still be named", () => {
  expect(everydayMachines(roster, null, now).map(d => d.device_id)).toEqual(["mac", "cloud", "union"]);
});

test("a session's current and moving workers remain visible", () => {
  expect(everydayMachines(roster, ["line", "ci"], now).map(d => d.device_id)).toEqual(["mac", "cloud", "line", "ci", "union"]);
});

test("a machine list holds every worker in service", () => {
  expect(listedMachines(roster, null, now)).toHaveLength(roster.length);
});

test("CI in the note behind a reservation does not make a machine a CI worker", () => {
  const noted = { ...cloud, reserved_for: "Nightly backups (then back to: Union CI)" };
  expect(everydayMachines([noted], null, now)).toHaveLength(1);
});

test("a cloud machine kept for its records or switched off is not offered, unless the session is on it", () => {
  const records = { ...cloud, device_id: "records", reserved_for: "records, until lifted" };
  const off = { ...cloud, device_id: "off", reserved_for: "off: account blocked" };
  expect(everydayMachines([cloud, records, off], null, now).map(d => d.device_id)).toEqual(["cloud"]);
  expect(everydayMachines([cloud, records, off], "records", now).map(d => d.device_id)).toEqual(["cloud", "records"]);
  expect(listedMachines([cloud, records, off], null, now)).toHaveLength(3);
});

test("a machine set up again is held by its old row", () => {
  const host = { instance_id: "i-1", managed_by: "mac", state: "running", at: now };
  const old = { ...cloud, device_id: "old", reserved_for: "records", cloud_host: host };
  expect(everydayMachines([{ ...cloud, cloud_host: host }, old], null, now)).toEqual([]);
});

test("machine names do not decide whether a host is infrastructure", () => {
  expect(everydayMachines([{ ...cloud, label: "union-line-99" }], null, now)).toHaveLength(1);
});
