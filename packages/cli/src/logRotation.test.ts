import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rotateLog, startLogRotation } from "./logRotation.js";

let dir = "";
let file = "";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "log-rotation-")); file = path.join(dir, "daemon.log"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a log past the limit moves aside and the next line starts a new one", () => {
  fs.writeFileSync(`${file}.1`, "oldest");
  fs.writeFileSync(file, "x".repeat(20));
  expect(rotateLog(file, 10)).toBe(true);
  fs.appendFileSync(file, "next\n");
  expect(fs.readFileSync(file, "utf8")).toBe("next\n");
  expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("x".repeat(20));
});

test("a log within the limit, or none at all, is left alone", () => {
  expect(rotateLog(file, 10)).toBe(false);
  fs.writeFileSync(file, "short");
  expect(rotateLog(file, 10)).toBe(false);
  expect(fs.existsSync(`${file}.1`)).toBe(false);
});

test("a Linux daemon rotates at start and keeps checking; a Mac leaves it to the watchdog", async () => {
  fs.writeFileSync(file, "x".repeat(20));
  startLogRotation(file, { platform: "darwin", maxBytes: 10, everyMs: 5 });
  await Bun.sleep(30);
  expect(fs.existsSync(`${file}.1`)).toBe(false);

  startLogRotation(file, { platform: "linux", maxBytes: 10, everyMs: 5 });
  expect(fs.existsSync(file)).toBe(false);
  fs.writeFileSync(file, "y".repeat(20));
  for (let i = 0; i < 100 && fs.existsSync(file); i++) await Bun.sleep(5);
  expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("y".repeat(20));
});
