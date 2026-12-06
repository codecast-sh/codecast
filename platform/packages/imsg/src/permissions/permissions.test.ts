import { expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Database } from "bun:sqlite";
import { automation, fullDiskAccess, readinessFromTccRows, settingsUrl } from "./permissions";

test("TCC rows read as readiness", () => {
  const rows = [
    { client: "com.example.app", indirect_object_identifier: "com.apple.MobileSMS", auth_value: 2 },
    { client: "com.other", indirect_object_identifier: "com.apple.MobileSMS", auth_value: 0 },
    { client: "com.third", indirect_object_identifier: "com.apple.MobileSMS", auth_value: 1 },
  ];
  expect(readinessFromTccRows(rows, "com.example.app", "com.apple.MobileSMS")).toBe("granted");
  expect(readinessFromTccRows(rows, "com.other", "com.apple.MobileSMS")).toBe("off");
  expect(readinessFromTccRows(rows, "com.third", "com.apple.MobileSMS")).toBe("unknown");
  expect(readinessFromTccRows(rows, "com.nobody", "com.apple.MobileSMS")).toBe("ask");
});

// Both probes answer "unknown" off macOS by design, so the readable cases only run there.
const onMac = process.platform === "darwin";

test.skipIf(!onMac)("automation is read from a TCC database when one is readable", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tcc-"));
  const file = path.join(dir, "TCC.db");
  const db = new Database(file);
  db.exec("create table access (service text, client text, client_type int, auth_value int, auth_reason int, indirect_object_identifier text)");
  db.exec("insert into access values ('kTCCServiceAppleEvents', 'com.example.app', 0, 2, 3, 'com.apple.MobileSMS')");
  db.close();
  process.env.IMSG_TCC_DB = file;
  expect(automation("com.example.app")).toBe("granted");
  expect(automation("com.example.app", "com.apple.Notes")).toBe("ask");
  process.env.IMSG_TCC_DB = path.join(dir, "missing.db");
  expect(automation("com.example.app")).toBe("unknown");
});

test.skipIf(!onMac)("full disk access probes a directory only it may list", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fda-"));
  process.env.IMSG_MESSAGES_DIR = dir;
  expect(fullDiskAccess()).toBe("granted");
  process.env.IMSG_MESSAGES_DIR = path.join(dir, "missing");
  expect(fullDiskAccess()).toBe("unknown");
});

test.skipIf(onMac)("both probes answer unknown off macOS", () => {
  expect(automation("com.example.app")).toBe("unknown");
  expect(fullDiskAccess()).toBe("unknown");
});

test("settings panes", () => {
  expect(settingsUrl("fullDiskAccess")).toContain("Privacy_AllFiles");
  expect(settingsUrl("automation")).toContain("Privacy_Automation");
});
