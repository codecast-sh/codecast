import { expect, test } from "bun:test";
import { everydayMachines, isOffReservation, listedMachines, machineHoldRow, machineHoldText } from "./cloudPlacement";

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

test("a purpose says a machine is switched off by the word off, alone or with why or until when", () => {
  for (const reserved_for of ["off", " OFF ", "off: disk full", "Off:x", "off : x", "off until Friday", "off  until 5 Jan", "off (disk full)", "off(x)"]) expect([reserved_for, isOffReservation({ reserved_for })]).toEqual([reserved_for, true]);
  for (const reserved_for of ["office", "Office builds", "offline", "offline tests", "off-peak builds", "off untilled land", "offsite: backups", "kept off", "records, until lifted", "ci: off", "", null, undefined]) expect([reserved_for, isOffReservation({ reserved_for })]).toEqual([reserved_for, false]);
});

test("what holds a machine is said with the reservation as it was written", () => {
  expect(machineHoldText({ reserved_for: "off" })).toBe("is switched off on purpose");
  expect(machineHoldText({ reserved_for: " off  until Friday " })).toBe('is switched off on purpose (reserved as "off until Friday")');
  expect(machineHoldText({ reserved_for: "records, until lifted" })).toBe("is kept for its records");
  for (const reserved_for of ["Office builds", "", undefined]) expect(machineHoldText({ reserved_for })).toBeNull();
});

test("one machine under several ids: switched off counts first, kept for its records first when asked about new work", () => {
  const row = (device_id: string, reserved_for?: string) => ({ device_id, reserved_for, cloud_host: { instance_id: "i-1" } });
  const records = row("records", "records"), off = row("off", "off: account blocked"), open = row("open");
  for (const rows of [[records, off, open], [off, records, open], [open, records, off]]) for (const d of rows) {
    expect(machineHoldRow(d, rows).device_id).toBe("off");
    expect(machineHoldRow(d, rows, "records").device_id).toBe("records");
  }
  expect(machineHoldRow(open, [open, records]).device_id).toBe("records");
});
