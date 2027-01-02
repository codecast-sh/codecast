import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NEEDRESTART_EXCEPTION_CONF, needrestartExceptionOff } from "./needrestartException.js";
import { DAEMON_KEEP_SESSIONS_SCRIPT, daemonUnitScript } from "./provisionLinux.js";

// Both scripts run whole against a made-up root, with stand-ins for sudo, systemctl and cast.
describe.skipIf(process.platform !== "linux").each(["setup", "repair"] as const)("the needrestart exception, written by the %s", (which) => {
  let root: string;
  const at = (...parts: string[]) => path.join(root, ...parts);
  const conf = () => at("etc/needrestart/conf.d/codecast.conf");
  const byHand = () => at("etc/needrestart/conf.d/by-hand.conf");
  const put = (name: string, body: string) => fs.writeFileSync(at("bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const listed = (dir: string) => fs.readdirSync(at(dir)).sort();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "needrestart-"));
    for (const dir of ["bin", "units", "home", "etc/needrestart/conf.d"]) fs.mkdirSync(at(dir), { recursive: true });
    put("sudo", '[ "$1" = -n ] && shift\nexec "$@"');
    put("systemctl", 'case "$1" in cat) exit 1;; show) echo process;; esac');
    put("sleep", "exit 0");
    put("cast", "exit 0");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Runs the script, which must succeed whatever becomes of the exception. */
  function run(): string {
    const script = (which === "setup" ? daemonUnitScript() : DAEMON_KEEP_SESSIONS_SCRIPT)
      .replaceAll("/etc/needrestart", at("etc/needrestart")).replaceAll("/etc/systemd/system", at("units"))
      .replaceAll("/sys/fs/cgroup", at("cgroup")).replaceAll("/usr/local/bin/cast", at("bin/cast")).replaceAll("/home/ubuntu", at("home"));
    const r = spawnSync(which === "setup" ? "bash" : "sh", which === "setup" ? ["-s"] : ["-c", script], {
      encoding: "utf8", input: which === "setup" ? script : "", env: { HOME: at("home"), PATH: `${at("bin")}:/usr/bin:/bin` },
    });
    expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
    expect(r.stdout.trim().split("\n").at(-1)).toBe(which === "setup" ? "DAEMON-UNIT-OK" : "process");
    return r.stdout;
  }

  test("a machine with needrestart gets the file, readable by all, and no leftover beside it", () => {
    expect(needrestartExceptionOff(run())).toBeNull();
    expect(fs.readFileSync(conf(), "utf8")).toBe(NEEDRESTART_EXCEPTION_CONF);
    expect(fs.statSync(conf()).mode & 0o777).toBe(0o644);
    expect(listed("etc/needrestart")).toEqual(["conf.d"]);
  });

  test("a second run changes nothing, and an older text is replaced", () => {
    run();
    const first = fs.statSync(conf());
    run();
    expect(fs.statSync(conf()).ino).toBe(first.ino);
    expect(fs.statSync(conf()).mtimeMs).toBe(first.mtimeMs);
    fs.writeFileSync(conf(), "# an older text\n");
    run();
    expect(fs.readFileSync(conf(), "utf8")).toBe(NEEDRESTART_EXCEPTION_CONF);
  });

  test("without needrestart nothing is made and nothing is said; once it is there the file comes", () => {
    fs.rmSync(at("etc/needrestart"), { recursive: true });
    expect(needrestartExceptionOff(run())).toBeNull();
    expect(listed("etc")).toEqual([]);
    fs.mkdirSync(at("etc/needrestart/conf.d"), { recursive: true });
    run();
    expect(fs.existsSync(conf())).toBe(true);
  });

  test("a folder the setup may not write is left alone without a word; once it may, the file comes", () => {
    // Root writes past the mode bits, so the refusal comes from sudo's own answer to the question.
    put("sudo", '[ "$1" = -n ] && shift\n[ "$1" = test ] && exit 1\nexec "$@"');
    expect(needrestartExceptionOff(run())).toBeNull();
    expect(listed("etc/needrestart/conf.d")).toEqual([]);
    put("sudo", '[ "$1" = -n ] && shift\nexec "$@"');
    run();
    expect(listed("etc/needrestart/conf.d")).toEqual(["codecast.conf"]);
  });

  test("a file perl refuses never reaches conf.d, the old one stays, and the output says so", () => {
    fs.writeFileSync(conf(), "# an older text\n");
    put("perl", "echo syntax error >&2; exit 255");
    expect(needrestartExceptionOff(run())).toContain("perl -c refused the file");
    expect(fs.readFileSync(conf(), "utf8")).toBe("# an older text\n");
    expect(listed("etc/needrestart")).toEqual(["conf.d"]);
  });

  test("a failed write or move is said, leaves nothing behind and fails nothing", () => {
    for (const [step, why] of [["tee", "could not write the file"], ["mv", "could not move the file"]]) {
      put("sudo", `[ "$1" = -n ] && shift\ncase "$*" in ${step}*etc/needrestart*) exit 1;; esac\nexec "$@"`);
      expect(needrestartExceptionOff(run())).toContain(why!);
      expect(listed("etc/needrestart")).toEqual(["conf.d"]);
      expect(listed("etc/needrestart/conf.d")).toEqual([]);
    }
  });

  test("a file written by hand with the same exception stays as it is, and both load together", () => {
    const text = "$nrconf{override_rc}{qr(^codecast-daemon\\.service$)} = 0;\n";
    fs.writeFileSync(byHand(), text);
    run();
    expect(fs.readFileSync(byHand(), "utf8")).toBe(text);
    // needrestart's own loop over conf.d.
    const perl = 'use strict; our %nrconf = (override_rc => {}); for my $fn (sort glob "$ARGV[0]/*.conf") { eval do { local(@ARGV, $/) = $fn; <> }; die "Error parsing $fn: $@" if $@ } print scalar(grep { "codecast-daemon.service" =~ /$_/ && !$nrconf{override_rc}{$_} } keys %{$nrconf{override_rc}});';
    const r = spawnSync("perl", ["-e", perl, at("etc/needrestart/conf.d")], { encoding: "utf8" });
    expect({ out: r.stdout, err: r.stderr }).toEqual({ out: "2", err: "" });
  });
});
