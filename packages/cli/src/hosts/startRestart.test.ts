import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RemoteHost } from "../remote/session-move.js";
import { bunWrapperScript, entryArgv } from "../bunIsolation.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { HOST_HOLDS_SCRIPT, noteInHostLog, parseHostHolds, readHostUpdates, restartHeldBy } from "./startRestart.js";

// The made-up host is a temporary home on this machine: its scripts run in a
// local shell, and its process list is a stand-in `ps`, so nothing that really
// runs here is read or counted.
const host = { user: "ubuntu", address: "10.0.0.1", keyPath: "/k" } as RemoteHost;
let home: string;
let live: ChildProcess;
let gone: number;

const exec = ((_h: RemoteHost, command: string, timeoutMs = 30_000) =>
  execFileSync("sh", ["-c", command], { env: { HOME: home, PATH: `${home}/.local/bin:/usr/bin:/bin` }, encoding: "utf8", timeout: timeoutMs }).trim()) as any;
const put = (rel: string, text: string, mode = 0o644) => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};
const runs = (...argv: string[]) => put(".local/bin/ps", `#!/bin/sh\ncat <<'EOL'\n${argv.join("\n")}\nEOL\n`, 0o755);
const holds = () => parseHostHolds(exec(host, HOST_HOLDS_SCRIPT));

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "start-restart-"));
  live = spawn("sleep", ["600"], { stdio: "ignore" });
  const done = spawn("true", { stdio: "ignore" });
  gone = done.pid!;
  await pollUntil(() => done.exitCode !== null, "the finished process to be gone");
  runs();
});
afterAll(() => {
  live.kill();
  fs.rmSync(home, { recursive: true, force: true });
});

test("a live flow run, deploy or cast run job on the host holds a restart; the files of finished ones do not", () => {
  expect(holds()).toEqual([]);
  put(".codecast/workflow-runs/a.pid", JSON.stringify({ pid: gone, at: 1 }));
  put(".codecast/line-deploys/dp-1.pid", JSON.stringify({ pid: gone, at: 1 }));
  put(".codecast/run/runs/r1/state.json", JSON.stringify({ id: "r1", phase: "done", pid: live.pid }));
  put(".codecast/run/runs/r2/state.json", JSON.stringify({ id: "r2", phase: "running", pid: gone }));
  expect(holds()).toEqual([]);
  put(".codecast/workflow-runs/b.pid", JSON.stringify({ pid: live.pid, at: 1 }));
  expect(holds()).toEqual(["a flow run"]);
  put(".codecast/line-deploys/dp-2.send.pid", JSON.stringify({ pid: live.pid, at: 1 }));
  put(".codecast/run/runs/r3/state.json", JSON.stringify({ id: "r3", phase: "running", pid: live.pid, cmdPid: gone }, null, 2));
  expect(holds()).toEqual(["a flow run", "a deploy", "a cast run job"]);
  fs.rmSync(path.join(home, ".codecast"), { recursive: true });
});

test("landings and gates run by hand are found in the process list, and only the kind of work is printed", () => {
  const cases: Array<[string, string[]]> = [
    ["/usr/local/bin/cast workflow run-daemon abc", ["a flow run"]],
    ["/usr/local/bin/cast line merge --pr 12", ["a landing"]],
    ["cast land --all", ["a landing"]],
    ["/bin/bash /usr/local/bin/cast ci gate", ["a release gate"]],
    ["codecast -- line deploy run dp-4", ["a deploy"]],
    ["/usr/local/bin/cast _daemon", []],
    ["claude -p run cast land with KEY=abc", []],
    ["bash -c cast ship now", []],
  ];
  for (const [argv, want] of cases) {
    runs(argv);
    expect([argv, holds()]).toEqual([argv, want]);
  }
  runs("cast land --token KEY=abc");
  expect(exec(host, HOST_HOLDS_SCRIPT)).not.toContain("KEY=abc");
  runs();
});

test("a landing, gate, deploy or run under this repo's own bun wrapper is found by the line the wrapper really runs", () => {
  // Stands in for bun and prints the command line a process list would show for it.
  put("bin/bun", '#!/bin/sh\necho "$0 $*"\n', 0o755);
  const bun = path.join(home, "bin/bun");
  for (const file of ["main.ts", "index.js"]) {
    const entry = path.join(home, "src", file);
    put("bin/cast", bunWrapperScript(`'${bun}'`, entry), 0o755);
    for (const start of [[path.join(home, "bin/cast")], entryArgv(bun, entry, "linux")]) {
      const line = (...args: string[]) => execFileSync(start[0]!, [...start.slice(1), ...args], { encoding: "utf8" }).trim();
      expect(line("ci", "gate")).toContain("--cwd");
      const cases: Array<[string[], string[]]> = [
        [["line", "merge", "--pr", "12"], ["a landing"]],
        [["ci", "gate"], ["a release gate"]],
        [["line", "deploy"], ["a deploy"]],
        [["flow", "run"], ["a flow run"]],
        [["_daemon"], []],
      ];
      for (const [args, want] of cases) {
        runs(line(...args));
        expect([args, holds()]).toEqual([args, want]);
      }
    }
  }
  runs();
});

test("a message still to be delivered holds a restart, and so does a check that cannot answer", async () => {
  const none = async () => 0;
  expect(await restartHeldBy(host, "dev-1", { exec, waiting: none })).toBeNull();
  expect(await restartHeldBy(host, "dev-1", { exec, waiting: async () => 1 })).toBe("a message to deliver on it");
  expect(await restartHeldBy(host, "dev-1", { exec, waiting: async () => 3 })).toBe("3 messages to deliver on it");
  expect(await restartHeldBy(host, undefined, { exec, waiting: none })).toContain("could not be read");
  expect(await restartHeldBy(host, "dev-1", { exec, waiting: async () => { throw new Error("offline"); } })).toContain("offline");
  expect(await restartHeldBy(host, "dev-1", { exec: (() => "HOLD a fl") as any, waiting: none })).toContain("did not finish");
});

test("the host's own update setting decides, and one nobody could read counts as off", () => {
  const cast = (config: string) => put(".local/bin/cast", `#!/bin/sh\n[ "$1" = config ] && [ "$CODECAST_NO_AUTO_UPDATE" = 1 ] && cat <<'EOL'\n${config}\nEOL\n`, 0o755);
  const read = () => readHostUpdates(host, exec);
  const rest = "  web_url: https://codecast.sh";
  cast(`Configuration:\n${rest}`);
  expect(read()).toBe("on");
  cast(`Configuration:\n  auto_update: true\n${rest}`);
  expect(read()).toBe("on");
  cast(`Configuration:\n  auto_update: false (managed by Acme)\n${rest}`);
  expect(read()).toBe("off");
  // A cast before 1.1.200 prints no auto_update line, whatever its settings file says.
  cast(`Configuration:\n${rest}`);
  put(".codecast/config.json", JSON.stringify({ auto_update: false }, null, 2));
  expect(read()).toBe("off");
  put(".codecast/config.json", JSON.stringify({ auto_update: true }, null, 2));
  expect(read()).toBe("on");
  cast("Configuration:");
  expect(read()).toBe("unreadable");
  fs.rmSync(path.join(home, ".local/bin/cast"));
  expect(readHostUpdates(host, (() => { throw new Error("ssh: timeout"); }) as any)).toBe("unreadable");
});

test("the note lands in the host's daemon log as one line, whatever the label holds", () => {
  noteInHostLog(host, "host_start_restart: by Ann's Mac $(touch x)\nsecond", exec);
  const log = fs.readFileSync(path.join(home, ".codecast/daemon.log"), "utf8");
  expect(log).toMatch(/^\[\d{4}-[^\]]+Z\] \[LIFECYCLE\] host_start_restart: by Ann's Mac \$\(touch x\) second\n$/);
});
