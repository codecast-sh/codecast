import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deferToMacSystemDaemonJob, findMacSystemDaemonJob, LOGIN_DAEMON_AGENTS, macDaemonJobFor, retireLoginDaemonAgents, startMacSystemDaemonJob } from "./macSystemDaemonJob";
import { macDaemonScript } from "./hosts/provisionMac";
import { functionBlock } from "./test-helpers/sourceRegion";

const LABEL = "sh.codecast.remote.codecast";

/** The plist host setup writes, taken from its own script with the shell's $CAST_BIN filled in. */
function hostSetupPlist(user = "codecast"): string {
  const script = macDaemonScript({ user, homeDir: `/Users/${user}` });
  const body = script.slice(script.indexOf("<<PLIST\n") + "<<PLIST\n".length, script.indexOf("\nPLIST\n"));
  return body.replaceAll("$CAST_BIN", `/Users/${user}/.local/bin/cast`);
}

const job = (user: string, args: string[], keepAlive = "<true/>") =>
  `<plist version="1.0"><dict><key>Label</key><string>x.job</string><key>UserName</key><string>${user}</string>` +
  `<key>ProgramArguments</key><array>${args.map((a) => `<string>${a}</string>`).join("")}</array>` +
  `<key>KeepAlive</key>${keepAlive}</dict></plist>`;

describe("macDaemonJobFor: the system job running THIS user's daemon", () => {
  test("host setup's own job counts for its user and for nobody else", () => {
    const plists = [{ name: `${LABEL}.plist`, content: hostSetupPlist() }];
    expect(macDaemonJobFor(plists, "codecast")).toBe(LABEL);
    expect(macDaemonJobFor(plists, "ec2-user")).toBeNull();
  });

  test("only a job that brings the daemon back after any exit", () => {
    const cast = "/Users/codecast/.local/bin/cast";
    expect(macDaemonJobFor([{ name: "x.plist", content: job("codecast", [cast, "_daemon"], "<false/>") }], "codecast")).toBeNull();
    expect(macDaemonJobFor([{ name: "x.plist", content: job("codecast", [cast, "_daemon"], "<dict><key>SuccessfulExit</key><false/></dict>") }], "codecast")).toBeNull();
    expect(macDaemonJobFor([{ name: "x.plist", content: job("codecast", [cast, "_watchdog"]) }], "codecast")).toBeNull();
    expect(macDaemonJobFor([{ name: "x.plist", content: job("codecast", ["/opt/foo_daemon"]) }], "codecast")).toBeNull();
    expect(macDaemonJobFor([{ name: "x.plist", content: job("codecast", ["/bin/sh", "-c", `exec ${cast} _daemon`]) }], "codecast")).toBe("x.job");
    expect(macDaemonJobFor([{ name: "y.job.plist", content: job("codecast", [cast, "_daemon"]).replace(/<key>Label<\/key><string>x\.job<\/string>/, "") }], "codecast")).toBe("y.job");
  });
});

describe("findMacSystemDaemonJob", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const launchDaemons = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launchdaemons-"));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, `${LABEL}.plist`), hostSetupPlist());
    fs.writeFileSync(path.join(dir, "com.other.helper.plist"), job("root", ["/usr/local/bin/helper"]));
    fs.writeFileSync(path.join(dir, "com.binary.plist"), "bplist00\u0000_daemon\u0000");
    return dir;
  };

  test("names the job only while launchd has it loaded", () => {
    const dir = launchDaemons();
    const asked: string[] = [];
    expect(findMacSystemDaemonJob("codecast", dir, (label) => (asked.push(label), true), "darwin")).toBe(LABEL);
    expect(asked).toEqual([LABEL]);
    expect(findMacSystemDaemonJob("codecast", dir, () => false, "darwin")).toBeNull();
  });

  test("none off a Mac, for another user, or without the folder", () => {
    const dir = launchDaemons();
    expect(findMacSystemDaemonJob("codecast", dir, () => true, "linux")).toBeNull();
    expect(findMacSystemDaemonJob("ec2-user", dir, () => true, "darwin")).toBeNull();
    expect(findMacSystemDaemonJob("codecast", path.join(dir, "missing"), () => true, "darwin")).toBeNull();
  });

  test("never throws, since the daemon asks before it takes its lock", () => {
    const dir = launchDaemons();
    expect(findMacSystemDaemonJob("codecast", dir, () => { throw new Error("spawn refused"); }, "darwin")).toBeNull();
    expect(findMacSystemDaemonJob(undefined, dir, () => { throw new Error("no lookup off a Mac"); }, "linux")).toBeNull();
  });
});

test("startMacSystemDaemonJob kickstarts the job with the host user's sudo, without -k", () => {
  const ran: string[][] = [];
  expect(startMacSystemDaemonJob(LABEL, (argv) => (ran.push(argv), true))).toEqual({ job: LABEL, started: true });
  expect(ran).toEqual([["sudo", "-n", "/bin/launchctl", "kickstart", `system/${LABEL}`]]);
  expect(startMacSystemDaemonJob(LABEL, () => false)).toEqual({ job: LABEL, started: false });
  expect(startMacSystemDaemonJob(LABEL, () => { throw new Error("sudo missing"); })).toEqual({ job: LABEL, started: false });
  expect(startMacSystemDaemonJob(null, () => { throw new Error("no job, no kickstart"); })).toBeNull();
});

test("deferToMacSystemDaemonJob retires the login-session jobs only beside a system job", () => {
  let retired = 0;
  expect(deferToMacSystemDaemonJob(LABEL, () => retired++)).toBe(LABEL);
  expect(retired).toBe(1);
  expect(deferToMacSystemDaemonJob(null, () => retired++)).toBeNull();
  expect(retired).toBe(1);
});

describe("retireLoginDaemonAgents", () => {
  const homes: string[] = [];
  afterEach(() => { for (const d of homes.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const home = (plists: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-home-"));
    homes.push(dir);
    fs.mkdirSync(path.join(dir, "Library", "LaunchAgents"), { recursive: true });
    for (const name of plists) fs.writeFileSync(path.join(dir, "Library", "LaunchAgents", name), "<plist/>");
    return dir;
  };
  const agents = (dir: string) => fs.readdirSync(path.join(dir, "Library", "LaunchAgents")).sort();

  test("deletes both agents' plists and boots them out a second later, the daemon agent last", () => {
    const dir = home(["sh.codecast.daemon.plist", "sh.codecast.watchdog.plist", "sh.codecast.daemon.plist.before-remote-setup"]);
    const scripts: string[] = [];
    const retired = retireLoginDaemonAgents({ home: dir, uid: 502, platform: "darwin", loaded: () => { throw new Error("a plist on disk needs no launchd read"); }, run: (s) => scripts.push(s) });
    expect(retired).toEqual([...LOGIN_DAEMON_AGENTS]);
    expect(agents(dir)).toEqual(["sh.codecast.daemon.plist.before-remote-setup"]);
    expect(scripts).toEqual(["sleep 1; /bin/launchctl bootout gui/502/sh.codecast.watchdog; /bin/launchctl bootout gui/502/sh.codecast.daemon"]);
  });

  test("boots out a loaded agent whose plist is already gone, and does nothing when nothing is there", () => {
    const scripts: string[] = [];
    const dir = home([]);
    expect(retireLoginDaemonAgents({ home: dir, uid: 502, platform: "darwin", loaded: (l) => l === "sh.codecast.daemon", run: (s) => scripts.push(s) })).toEqual(["sh.codecast.daemon"]);
    expect(scripts).toEqual(["sleep 1; /bin/launchctl bootout gui/502/sh.codecast.daemon"]);
    expect(retireLoginDaemonAgents({ home: dir, uid: 502, platform: "darwin", loaded: () => false, run: (s) => scripts.push(s) })).toEqual([]);
    expect(scripts).toHaveLength(1);
  });

  test("off a Mac it touches nothing, and a failing launchctl never throws", () => {
    const dir = home(["sh.codecast.daemon.plist"]);
    expect(retireLoginDaemonAgents({ home: dir, uid: 1000, platform: "linux", run: () => { throw new Error("never on Linux"); } })).toEqual([]);
    expect(agents(dir)).toEqual(["sh.codecast.daemon.plist"]);
    const boom = () => { throw new Error("launchctl failed"); };
    expect(retireLoginDaemonAgents({ home: dir, uid: 502, platform: "darwin", loaded: boom, run: boom })).toEqual(["sh.codecast.daemon"]);
  });
});

// The callers are inline in index.ts and daemon.ts, which cannot be imported
// without running the CLI, so their order is checked in the source.
describe("every path that starts a daemon defers to the Mac system job first", () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dir, file), "utf-8");
  const before = (body: string, first: string, later: string) => {
    expect(body.indexOf(first), first).toBeGreaterThan(-1);
    expect(body.indexOf(later), later).toBeGreaterThan(body.indexOf(first));
  };
  const index = read("index.ts");
  const daemon = read("daemon.ts");

  test("autostart and `cast setup` retire the login-session jobs instead of installing them", () => {
    before(functionBlock(index, "ensureAutostart").text, "if (deferToMacSystemDaemonJob()) return false;", "sh.codecast.daemon.plist");
    const setup = index.slice(index.indexOf('.command("setup")'));
    before(setup, "options.disable ? null : deferToMacSystemDaemonJob()", "else setupMacOS(options.disable)");
  });

  test("start kicks the job and never spawns or kicks an agent beside it", () => {
    before(functionBlock(index, "startDaemonQuiet").text, "startMacSystemDaemonJob()", "kickstartManagedDaemon()");
    before(functionBlock(index, "startDaemon").text, "startMacSystemDaemonJob()", "getManagedDaemonPlistPath()");
  });

  test("the daemon retires an agent before its lock, and exits to restart instead of spawning", () => {
    const main = functionBlock(daemon, "main").text;
    before(main, "retireLoginDaemonAgents()", "acquireLock()");
    expect(main).toContain("const underLaunchd = isManagedByLaunchd() || macSystemJob !== null;");
    const restart = functionBlock(daemon, "restartDaemonProcess").text;
    before(restart, "if (findMacSystemDaemonJob())", "requestLaunchdRestart()");
    before(restart, "if (findMacSystemDaemonJob())", "spawnReplacement()");
    before(functionBlock(daemon, "runWatchdog").text, "if (!daemonAlive && findMacSystemDaemonJob())", 'logLine("Daemon not running, restarting...")');
  });
});
