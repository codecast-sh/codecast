import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { placeXcodeScript } from "./provision.js";

let root: string;
const at = (...p: string[]) => path.join(root, ...p);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "place-xcode-"));
  for (const d of ["tmp", "home/.local/bin", "src/Tool.app"]) fs.mkdirSync(at(d), { recursive: true });
  // The script's own PATH starts with this folder: no real sudo runs here.
  fs.writeFileSync(at("home/.local/bin/sudo"), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  // macOS's mktemp does not look at TMPDIR.
  fs.writeFileSync(at("home/.local/bin/mktemp"), '#!/bin/sh\nexec /usr/bin/mktemp -d "$TMPDIR/scratch.XXXXXX"\n', { mode: 0o755 });
  fs.writeFileSync(at("src/Tool.app/file"), "x".repeat(200_000));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const script = () => `${placeXcodeScript("Tool.app", "gzip -d", at("Placed.app"))}; echo IN-PLACE`;
const env = () => ({ ...process.env, HOME: at("home"), TMPDIR: at("tmp") });
const packed = () => spawnSync("tar", ["-C", at("src"), "-czf", "-", "Tool.app"]).stdout;

test("the app is put in place and the scratch folder goes", () => {
  const r = spawnSync("bash", ["-c", script()], { env: env(), input: packed(), encoding: "utf8" });
  expect([r.status, r.stdout.trim()]).toEqual([0, "IN-PLACE"]);
  expect(fs.statSync(at("Placed.app/file")).size).toBe(200_000);
  expect(fs.readdirSync(at("tmp"))).toEqual([]);
});

test("a stream that is cut leaves neither the scratch folder nor half an app", () => {
  const whole = packed();
  const r = spawnSync("bash", ["-c", script()], { env: env(), input: whole.subarray(0, whole.length >> 1), encoding: "utf8" });
  expect(r.status).not.toBe(0);
  expect(r.stdout).not.toContain("IN-PLACE");
  expect(fs.existsSync(at("Placed.app"))).toBe(false);
  expect(fs.readdirSync(at("tmp"))).toEqual([]);
});

test("a shell told to stop cleans up as it goes", async () => {
  const child = spawn("bash", ["-c", script()], { env: env(), stdio: ["pipe", "ignore", "ignore"] });
  const ended = new Promise<number | null>((resolve) => child.on("exit", resolve));
  for (let i = 0; i < 500 && !fs.readdirSync(at("tmp")).length; i++) await new Promise((r) => setTimeout(r, 20));
  expect(fs.readdirSync(at("tmp")).length).toBe(1);
  // Past the line that sets the clean-up, into the wait for the stream.
  await new Promise((r) => setTimeout(r, 300));
  child.kill("SIGTERM");
  child.stdin!.end();
  expect(await ended).not.toBe(0);
  expect(fs.readdirSync(at("tmp"))).toEqual([]);
});

test("no scratch folder, nothing removed", () => {
  const r = spawnSync("bash", ["-c", script()], { env: { ...env(), TMPDIR: at("nowhere") }, input: packed(), encoding: "utf8" });
  expect(r.status).not.toBe(0);
  expect(fs.existsSync(at("Placed.app"))).toBe(false);
});
