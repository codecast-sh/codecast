import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { macDaemonScript } from "./provisionMac.js";

// The host scripts run here under bash with stand-ins first on MAC_HOST_PATH
// ($HOME/.local/bin). Each records its argv in $HOME/log, and launchctl answers
// from flag files in $HOME/state (gui: the login's desktop session exists;
// sysjob: the old boot-time job is loaded). The sudo stand-in runs nothing as
// root and deletes nothing.
const FAKES: Record<string, string> = {
  sudo: `echo "sudo $*" >> "$HOME/log"
while [ $# -gt 0 ]; do case "$1" in -n|-H) shift;; -u) shift 2;; *) break;; esac; done
case "$1" in true|rm) exit 0;; *) exec "$@";; esac`,
  launchctl: `echo "launchctl $*" >> "$HOME/log"
S="$HOME/state"
case "$1" in
  print) case "$2" in
    system/*) [ -e "$S/sysjob" ] || exit 113;;
    gui/*/sh.codecast.daemon) [ -e "$S/agent" ] || exit 113
      n=$(( $(cat "$S/polls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/polls"
      if [ -e "$S/agent-running" ] || { [ -e "$S/agent-starts" ] && [ "$n" -ge 3 ]; }; then printf '\\tstate = running\\n'; else printf '\\tstate = spawn scheduled\\n'; fi;;
    gui/*) [ -e "$S/gui" ] || exit 113;;
  esac;;
  bootout) case "$2" in system/*) rm -f "$S/sysjob";; esac;;
  asuser) shift 2; export ASUSER=1; exec "$@";;
  kickstart) pid=$(cat "$HOME/.codecast/daemon.pid" 2>/dev/null || true)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "kickstart-while-alive" >> "$HOME/log"; fi;;
esac
exit 0`,
  cast: `echo "cast $* noautostart=\${CODECAST_NO_AUTOSTART:-unset} asuser=\${ASUSER:-0} marker=$([ -e "$HOME/.codecast/remote-device" ] && echo yes || echo no)" >> "$HOME/log"
if [ "$1" = setup ] && [ "\${ASUSER:-0}" = 1 ]; then touch "$HOME/state/agent"; fi`,
  id: `case "$1" in -u) echo 502;; *) echo codecast;; esac`,
  sleep: "exit 0",
};

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function fakeHost(state: string[]): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mac-host-"));
  homes.push(home);
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(home, "state"));
  for (const [name, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const flag of state) fs.writeFileSync(path.join(home, "state", flag), "");
  return home;
}

function runOn(home: string, script: string) {
  const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
  const log = fs.existsSync(path.join(home, "log")) ? fs.readFileSync(path.join(home, "log"), "utf8").trim().split("\n") : [];
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, log };
}

const at = (log: string[], start: string) => log.findIndex((line) => line.startsWith(start));

describe("macDaemonScript", () => {
  test("runs cast setup inside the login's desktop session and waits for the job's daemon", () => {
    const home = fakeHost(["gui", "agent-starts"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    expect(r.log).toContain("cast setup noautostart=1 asuser=1 marker=yes");
    expect(at(r.log, "sudo launchctl asuser 502 sudo -n -H -u codecast env PATH=")).toBeGreaterThan(-1);
    expect(r.log.some((line) => line.includes("bootstrap system") || line.includes("LaunchDaemons"))).toBe(false);
  });

  test("deletes the boot-time job earlier host setup installed before setting up the login's", () => {
    const home = fakeHost(["gui", "agent-starts", "sysjob"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    const bootout = at(r.log, "launchctl bootout system/sh.codecast.remote.codecast");
    expect(bootout).toBeGreaterThan(-1);
    expect(at(r.log, "sudo rm -f /Library/LaunchDaemons/sh.codecast.remote.codecast.plist")).toBeGreaterThan(bootout);
    expect(at(r.log, "cast setup")).toBeGreaterThan(bootout);
    expect(fs.existsSync(path.join(home, "state", "sysjob"))).toBe(false);
  });

  test("leaves a login-session job that already runs the daemon alone", () => {
    const home = fakeHost(["gui", "agent", "agent-running"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    expect(r.log.some((line) => line.startsWith("cast ") || line.includes("launchctl asuser"))).toBe(false);
  });

  test("with no desktop session yet, installs the job for the next login and starts no daemon from ssh", () => {
    const home = fakeHost(["agent-starts"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-AT-LOGIN");
    expect(r.stdout).not.toContain("MAC-DAEMON-OK");
    expect(r.log).toContain("cast setup noautostart=1 asuser=0 marker=yes");
    expect(r.log.some((line) => line.includes("launchctl asuser"))).toBe(false);
  });

  test("fails when the login-session job never runs the daemon", () => {
    const home = fakeHost(["gui"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.status).toBe(1);
    expect(r.stdout).not.toContain("MAC-DAEMON");
    expect(r.stderr).toContain("did not start");
  });

  test("says the Mac has no daemon when the old boot-time job is gone and the new job fails", () => {
    const home = fakeHost(["gui", "sysjob"]);
    const r = runOn(home, macDaemonScript({ user: "codecast" }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("NO DAEMON RUNS ON THIS MAC");
    expect(r.stderr).toContain("sh.codecast.remote.codecast was removed");
  });

  test("a failure with no old boot-time job does not claim one was removed", () => {
    const r = runOn(fakeHost(["gui"]), macDaemonScript({ user: "codecast" }));
    expect(r.status).toBe(1);
    expect(r.stderr).not.toContain("NO DAEMON");
  });

  test("refuses a username it would have to quote", () => {
    expect(() => macDaemonScript({ user: "bad'user" })).toThrow("unsupported");
  });
});

describe("macDaemonScript with restart (cast hosts update --restart)", () => {
  const restart = macDaemonScript({ user: "codecast" }, { restart: true });
  const KICKSTART = "launchctl kickstart gui/502/sh.codecast.daemon";
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // Never the whole job down: no kickstart -k, no bootout of the login-session job, no cast stop.
  const takesJobDown = (log: string[]) => log.some((line) => line.includes("kickstart -k") || line.includes("bootout gui") || line.startsWith("cast stop"));

  // The daemon is launchd's child on a Mac, reaped the moment it dies. A child
  // of this test would stay a zombie while spawnSync blocks, so the stand-in
  // is orphaned to init, and each wait in the script lasts a real 0.1 s.
  function restartWith(daemon: string, state = ["gui", "agent", "agent-running"]) {
    const home = fakeHost(state);
    fs.writeFileSync(path.join(home, ".local", "bin", "sleep"), `#!/bin/sh\necho "sleep $*" >> "$HOME/log"\nexec /bin/sleep 0.1\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
    const pid = Number(spawnSync("/bin/sh", ["-c", `(${daemon}) >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim());
    fs.writeFileSync(path.join(home, ".codecast", "daemon.pid"), String(pid));
    const r = runOn(home, restart);
    return { r, pid, waits: r.log.filter((line) => line.startsWith("sleep")).length };
  }

  test("stops the daemon's process, then has launchd start the job again without taking it down", () => {
    const { r, pid, waits } = restartWith("exec /bin/sleep 300");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    expect(alive(pid)).toBe(false);
    expect(waits).toBeLessThan(3);
    expect(r.log).toContain(KICKSTART);
    expect(r.log).not.toContain("kickstart-while-alive");
    expect(takesJobDown(r.log)).toBe(false);
    expect(r.log.some((line) => line.startsWith("cast "))).toBe(false);
  });

  test("kills a daemon that ignores the stop, and kicks the job once it is gone", () => {
    const { r, pid, waits } = restartWith("trap '' TERM; exec /bin/sleep 300");
    expect(r.status).toBe(0);
    expect(alive(pid)).toBe(false);
    expect(waits).toBeGreaterThanOrEqual(10);
    expect(r.log).toContain(KICKSTART);
    expect(r.log).not.toContain("kickstart-while-alive");
  });

  test("with no daemon running, only kicks the job", () => {
    const r = runOn(fakeHost(["gui", "agent", "agent-starts"]), restart);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    expect(r.log).toContain(KICKSTART);
    expect(takesJobDown(r.log)).toBe(false);
  });

  test("moves a Mac still on the boot-time job to the login session, installing the job it lacks", () => {
    const r = runOn(fakeHost(["gui", "sysjob", "agent-starts"]), restart);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    const bootout = at(r.log, "launchctl bootout system/sh.codecast.remote.codecast");
    expect(bootout).toBeGreaterThan(-1);
    expect(at(r.log, "cast setup noautostart=1 asuser=1")).toBeGreaterThan(bootout);
    expect(r.log).not.toContain(KICKSTART);
    expect(takesJobDown(r.log)).toBe(false);
  });

  test("reinstalls a login-session job an earlier release deleted rather than kicking a job that is not there", () => {
    const r = runOn(fakeHost(["gui", "agent-starts"]), restart);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-OK");
    expect(r.log).toContain("cast setup noautostart=1 asuser=1 marker=yes");
    expect(r.log).not.toContain(KICKSTART);
  });

  test("with no desktop session, removes the boot-time job and reports that the daemon waits for the login", () => {
    const r = runOn(fakeHost(["sysjob"]), restart);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MAC-DAEMON-AT-LOGIN");
    expect(at(r.log, "launchctl bootout system/sh.codecast.remote.codecast")).toBeGreaterThan(-1);
  });
});
