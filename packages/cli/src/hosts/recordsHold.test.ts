import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { holdHostRecords, HOLD_NEW_DAEMON_SCRIPT, HOLD_NEW_MAC_DAEMON_SCRIPT, startHostHold, recordsHoldMissing, recordsHoldReason, recordsHoldScript, RECORDS_HOLD_READ_SCRIPT } from "./recordsHold";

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

const CAST = `echo "$1 autostart-off=\${CODECAST_NO_AUTOSTART:-0}" >> "$HOME/cast.log"
case "$1 $2" in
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

test("Claude's settings are never opened to other users: an old file keeps its mode, a new one is the owner's alone", () => {
  for (const before of [0o600, 0o640, null]) {
    const h = fakeHost(CAST);
    try {
      const file = path.join(h.home, ".claude", "settings.json");
      if (before !== null) {
        fs.mkdirSync(path.dirname(file));
        fs.writeFileSync(file, "{}");
        fs.chmodSync(file, before);
      }
      h.run(recordsHoldScript("records"));
      expect(fs.statSync(file).mode & 0o777).toBe(before ?? 0o600);
    } finally { h.done(); }
  }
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

/** launchctl as a Mac answers it: a job is loaded while its flag file exists, and bootout unloads it. */
function fakeMac(jobs: string[]) {
  const h = fakeHost(CAST);
  const agents = path.join(h.home, "Library", "LaunchAgents");
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(path.join(h.home, "jobs"));
  const bin = path.join(h.home, ".local", "bin");
  const write = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  write("sudo", `shift; exec "$@"`);
  write("sleep", "exit 0");
  write("launchctl", `j="$HOME/jobs/$(basename "$2")"; case "$1" in print) [ -e "$j" ] || exit 113;; bootout) [ -e "$HOME/stuck" ] || rm -f "$j";; esac`);
  for (const job of jobs) {
    fs.writeFileSync(path.join(h.home, "jobs", job), "");
    fs.writeFileSync(path.join(agents, `${job}.plist`), "plist");
  }
  return { ...h, agents, loaded: () => fs.readdirSync(path.join(h.home, "jobs")) };
}
const MAC_JOBS = ["sh.codecast.daemon", "sh.codecast.watchdog"];

test("a Mac image's daemon and watchdog are unloaded and stay off after a restart; one with an identity is left alone", () => {
  const h = fakeMac(MAC_JOBS);
  try {
    expect(h.run(HOLD_NEW_MAC_DAEMON_SCRIPT)).toContain("DAEMON-OFF");
    expect(h.loaded()).toEqual([]);
    expect(fs.readdirSync(h.agents).sort()).toEqual(MAC_JOBS.map((job) => `${job}.plist.held`));
  } finally { h.done(); }
  const busy = fakeMac(MAC_JOBS);
  try {
    fs.writeFileSync(path.join(busy.home, ".codecast", "config.json"), "{}");
    expect(busy.run(HOLD_NEW_MAC_DAEMON_SCRIPT)).toContain("DAEMON-LEFT");
    expect(busy.loaded().sort()).toEqual(MAC_JOBS);
  } finally { busy.done(); }
});

test("a Mac whose daemon will not unload stops the setup, and a bare one passes", () => {
  const h = fakeMac(MAC_JOBS);
  try {
    fs.writeFileSync(path.join(h.home, "stuck"), "");
    expect(() => h.run(HOLD_NEW_MAC_DAEMON_SCRIPT)).toThrow();
  } finally { h.done(); }
  const bare = fakeMac([]);
  try { expect(bare.run(HOLD_NEW_MAC_DAEMON_SCRIPT)).toContain("DAEMON-OFF"); } finally { bare.done(); }
});

for (const platform of ["linux", "darwin"] as const) {
  test(`${platform}: the hold reads back before the config lands and again before the daemon, and no script starts it`, () => {
    const h = platform === "darwin" ? fakeMac(MAC_JOBS) : fakeHost(CAST);
    try {
      const hold = startHostHold(platform, h.run, "records")!;
      hold.beforeConfig();
      expect(JSON.parse(h.run(RECORDS_HOLD_READ_SCRIPT))).toMatchObject({ hold: "records", cleanup_days: 3650 });
      fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
      // The home mirror writes Claude's settings after the first pass.
      fs.writeFileSync(path.join(h.home, ".claude", "settings.json"), JSON.stringify({ cleanupPeriodDays: 30 }));
      hold.beforeDaemon();
      expect(JSON.parse(h.run(RECORDS_HOLD_READ_SCRIPT))).toEqual({ cast: "1.1.770", auto_update: false, cleanup_days: 3650, hold: "records" });
      const calls = fs.readFileSync(path.join(h.home, "cast.log"), "utf-8").trim().split("\n");
      expect(calls.every((c) => c.endsWith("autostart-off=1"))).toBe(true);
      expect(calls.some((c) => c.startsWith("stop"))).toBe(false);
    } finally { h.done(); }
  });
}

test("a failed read-back stops a new host's daemon and leaves a host already in use running", () => {
  for (const inUse of [false, true]) {
    const h = fakeHost(CAST.replace("1.1.770", "1.1.700"));
    try {
      if (inUse) fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
      const hold = startHostHold("linux", h.run, "records")!;
      expect(() => hold.beforeConfig()).toThrow("codecast is 1.1.700");
      fs.writeFileSync(path.join(h.home, ".codecast", "config.json"), "{}");
      expect(() => hold.beforeDaemon()).toThrow("codecast is 1.1.700");
      expect(fs.readFileSync(path.join(h.home, "cast.log"), "utf-8").includes("stop ")).toBe(!inUse);
    } finally { h.done(); }
  }
});

test("a machine that holds nothing touches no host", () => {
  expect(startHostHold("darwin", () => { throw new Error("ran"); }, null)).toBeNull();
});
