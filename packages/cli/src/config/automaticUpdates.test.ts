import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { automaticUpdates } from "./automaticUpdates.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-updates-"));
const file = path.join(dir, "config.json");
beforeEach(() => fs.rmSync(file, { recursive: true, force: true }));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const read = (text: string) => { fs.writeFileSync(file, text); return automaticUpdates(file); };

test("on by default, also before there is a settings file; off when a person said so", () => {
  expect(automaticUpdates(file)).toBe("on");
  expect(read("{}")).toBe("on");
  expect(read('{"auto_update":true}')).toBe("on");
  expect(read('{"auto_update":false}')).toBe("off");
});

test("a token this machine cannot decrypt does not hide the setting", () => {
  expect(read('{"auth_token":"enc:v1:broken","auto_update":false}')).toBe("off");
});

test("settings that cannot be read are not taken for the default", () => {
  for (const text of ["", '{"auto_update":fal', "null", "[]", '"off"']) expect(read(text)).toBe("unreadable");
  fs.rmSync(file);
  fs.mkdirSync(file);
  expect(automaticUpdates(file)).toBe("unreadable");
});

test("a team's policy decides over the file", () => {
  expect(read('{"auto_update":true,"team_policy":{"team_id":"t1","team_name":"Acme","policy":{"auto_update":"off"}}}')).toBe("off");
});
