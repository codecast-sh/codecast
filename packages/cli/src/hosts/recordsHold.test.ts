import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { holdHostRecords, HOLD_NEW_DAEMON_SCRIPT, recordsHoldMissing, recordsHoldReason, recordsHoldScript, RECORDS_HOLD_READ_SCRIPT } from "./recordsHold";

const good = { cast: "1.1.768", auto_update: false, cleanup_days: 3650, hold: "records" };

test("a held machine passes its hold on, and one that holds nothing passes none", () => {
  const archive = { on: false, idleDays: 3 };
  expect(recordsHoldReason({ archive, hold: { host: "records", paths: [] } })).toBe("records");
  expect(recordsHoldReason({ archive, hold: { host: null, paths: [{ path: "/x" }] } })).toBeNull();
  expect(recordsHoldReason({ unreadable: "bad file" })).toBeTruthy();
});

test("each setting that did not take is named, and an unreadable host never passes", () => {
  expect(recordsHoldMissing(JSON.stringify(good))).toEqual([]);
  expect(recordsHoldMissing(JSON.stringify({ ...good, cast: "1.1.1000" }))).toEqual([]);
  expect(recordsHoldMissing(JSON.stringify({ ...good, cast: "1.1.767" }))).toHaveLength(1);
  expect(recordsHoldMissing(JSON.stringify({ ...good, cast: "" }))).toHaveLength(1);
  expect(recordsHoldMissing(JSON.stringify({ ...good, auto_update: null }))).toHaveLength(1);
  expect(recordsHoldMissing(JSON.stringify({ ...good, cleanup_days: null }))).toHaveLength(1);
  expect(recordsHoldMissing(JSON.stringify({ ...good, hold: null }))).toHaveLength(1);
  expect(recordsHoldMissing("")).toHaveLength(1);
});

/** Run a script as a host would, in a throwaway home whose `cast` and `sudo` are stand-ins. */
function fakeHost(cast: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "records-hold-"));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, ".codecast"));
  const write = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  write("cast", cast);
  write("sudo", `echo "$*" >> "$HOME/sudo.log"; case "$*" in *is-active*) exit 3;; esac; exit 0`);
  const run = (script: string) => {
    // The stand-in wins over a cast installed on the machine running this test.
    const r = spawnSync("bash", ["-s"], { input: script.replace('PATH="/usr/local/bin:', 'PATH="'), encoding: "utf-8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  return { home, run, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const CAST = `case "$1 $2" in
"-V ") echo 1.1.770;;
"ws hold") echo '{"hold":{"host":"'"$5"'"}}' > "$HOME/.codecast/host-trees.json";;
"update --no-auto") echo '{"auto_update":false}' > "$HOME/.codecast/config.json";;
esac`;

test("the scripts set every setting, keep what Claude's settings held, and read back clean", () => {
  const h = fakeHost(CAST);
  try {
    fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
    fs.mkdirSync(path.join(h.home, ".claude"));
    fs.writeFileSync(path.join(h.home, ".claude", "settings.json"), JSON.stringify({ model: "opus", cleanupPeriodDays: 30 }));
    holdHostRecords("records, until it's lifted", h.run);
    expect(JSON.parse(fs.readFileSync(path.join(h.home, ".claude", "settings.json"), "utf-8"))).toEqual({ model: "opus", cleanupPeriodDays: 3650 });
    expect(JSON.parse(h.run(RECORDS_HOLD_READ_SCRIPT))).toEqual({ cast: "1.1.770", auto_update: false, cleanup_days: 3650, hold: "records, until it's lifted" });
  } finally { h.done(); }
});

test("a host whose cast is too old is refused by name", () => {
  const h = fakeHost(CAST.replace("1.1.770", "1.1.700"));
  try {
    fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
    expect(() => holdHostRecords("records", h.run)).toThrow("takes no session: codecast is 1.1.700");
  } finally { h.done(); }
});

test("before the account's config lands the hold is set without touching updates", () => {
  const h = fakeHost(CAST);
  try {
    expect(h.run(recordsHoldScript("records"))).toContain("RECORDS-HOLD-SET");
    expect(fs.existsSync(path.join(h.home, ".codecast", "config.json"))).toBe(false);
  } finally { h.done(); }
});

test("an image's daemon is switched off on a new host and left alone on one with an identity", () => {
  const h = fakeHost(CAST);
  try {
    expect(h.run(HOLD_NEW_DAEMON_SCRIPT)).toContain("DAEMON-OFF");
    expect(fs.readFileSync(path.join(h.home, "sudo.log"), "utf-8")).toContain("disable --now codecast-daemon.service");
    fs.rmSync(path.join(h.home, "sudo.log"));
    fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
    expect(h.run(HOLD_NEW_DAEMON_SCRIPT)).toContain("DAEMON-LEFT");
    expect(fs.existsSync(path.join(h.home, "sudo.log"))).toBe(false);
  } finally { h.done(); }
});
