import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { osUserName } from "./agentEnv.js";
import { execFileSync, spawn } from "./proc.js";
import * as scopes from "./memoryScope.js";
import { ciPlaces, memoryLimits, killedProcess, scopePane, spawnScoped, type Limits } from "./memoryScope.js";

const MiB = 1024 ** 2;
const GiB = 1024 * MiB;
const limitsOf = (...args: Parameters<typeof memoryLimits>) => {
  const limits = memoryLimits(...args)!;
  return [limits.total / GiB, limits.limit / GiB];
};
test("reserve space for the daemon, watchers and OS before dividing the budget", () => {
  expect(limitsOf("agent", 128 * GiB, 0)).toEqual([64, 16]);
  expect(limitsOf("ci", 128 * GiB, 0)[1]).toBeCloseTo(64 / 3);
  const [total, limit] = limitsOf("agent", 32 * GiB, 7 * GiB);
  expect(total).toBeCloseTo(13.8);
  expect(limit).toBe(total!);
  expect(limitsOf("ci", 32 * GiB, 0, { ciGiB: 5, totalGiB: 8 })).toEqual([8, 5]);
  expect(limitsOf("agent", 32 * GiB, 0, { agentGiB: 10, totalGiB: 8 })).toEqual([8, 8]);
});

test("the shared limit grows as the host drains, never shrinks, and never opens too small to work in", () => {
  const ram = 30.81 * GiB;
  expect(limitsOf("agent", ram, 13 * GiB)[0]).toBeCloseTo(7.03, 1);
  expect(limitsOf("agent", ram, 2 * GiB, {}, 7 * GiB)[0]).toBeCloseTo(15.4, 1);
  expect(limitsOf("agent", ram, 19 * GiB, {}, 15 * GiB)[0]).toBe(15);
  // 1.03 and 2.70 GiB before: less than one agent and one Local CI run use.
  expect(memoryLimits("agent", ram, 19 * GiB)).toBeUndefined();
  expect(memoryLimits("ci", 123 * GiB, 100 * GiB)).toBeUndefined();
});

test("a pinned size holds on a busy host, and one that cannot work is refused out loud", () => {
  const ram = 30.81 * GiB;
  const refused: string[] = [];
  const refuse = (message: string) => { refused.push(message); };
  for (const outside of [0, 13 * GiB, 19 * GiB]) {
    expect(limitsOf("agent", ram, outside, { totalGiB: 13 }, 0, refuse)[0]).toBe(13);
  }
  expect(refused).toEqual([]);
  expect(limitsOf("agent", ram, 0, { totalGiB: 30 }, 0, refuse)[0]).toBeCloseTo(15.4, 1);
  expect(limitsOf("agent", ram, 0, { totalGiB: 1 }, 0, refuse)[0]).toBeCloseTo(15.4, 1);
  expect(limitsOf("ci", ram, 0, { totalGiB: 13, ciGiB: 0.5 }, 0, refuse)[1]).toBeCloseTo(13 / 3);
  expect(refused.map(message => message.split(" ").slice(0, 3).join(" "))).toEqual(["Ignoring totalGiB 30", "Ignoring totalGiB 1", "Ignoring ciGiB 0.5"]);
});

test("ordinary agents leave room for Local CI at the default sizes", () => {
  // Agent trees measured up to 1.38 GiB. The first slice is offload-2 at rest, the second a busy one.
  const [, ci] = limitsOf("ci", 30.81 * GiB, 0, { totalGiB: 13.22 });
  expect(Math.floor((13.22 - 5 * 1.38) / ci!)).toBe(1);
  const [small, smallCi] = limitsOf("ci", 30.81 * GiB, 14 * GiB);
  expect(Math.floor((small! - 1.38) / smallCi!)).toBe(1);
});

test("a kill inside a working agent is a line in its conversation, not a failed session", async () => {
  const calls: unknown[][] = [];
  const sync = {
    addMessage: async (message: { role: string; content: string }) => { calls.push(["line", message.role, message.content]); return ""; },
    setSessionError: async (...args: unknown[]) => { calls.push(["error", ...args]); },
  };
  await scopes.reportMemoryKill(sync, "c1", "Linux killed python3.", true);
  await scopes.reportMemoryKill(sync, "c1", "Linux killed claude.", false);
  expect(calls).toEqual([
    ["line", "system", "Linux killed python3. The agent is still running."],
    ["error", "c1", "Linux killed claude.", { force: true }],
  ]);
});

test("match a kernel victim only to its own scope", () => {
  const lines = "oom_memcg=/jobs,task_memcg=/jobs/one.scope,task=bun,pid=12,uid=1000\n" +
    "oom_memcg=/jobs/two.scope,task_memcg=/jobs/two.scope,task=python,pid=17,uid=1000";
  expect(killedProcess(lines, "one.scope")).toEqual({ name: "bun", pid: 12, aggregate: true });
  expect(killedProcess(lines, "three.scope")).toBeUndefined();
});

const linux = test.skipIf(process.platform !== "linux");
linux("failed placement still executes the original command once, with the same pid and environment", async () => {
  const child = spawnScoped("agent", "/bin/sh", ["-c", 'echo "$$ $MARKER"'], {
    env: { MARKER: "ok" }, stdio: ["ignore", "pipe", "inherit"],
  }, undefined, { slice: "invalid unit", total: GiB, limit: GiB });
  let output = "";
  child.stdout!.on("data", data => { output += data; });
  await once(child, "close");
  expect(output).toBe(child.pid + " ok\n");
});

const real = test.skipIf(process.platform !== "linux" || process.env.CAST_SCOPE_TEST !== "1");
const runtime = "/run/user/" + process.getuid?.();
const env = { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" };
async function isolated(run: (limits: Limits) => Promise<void>) {
  const slice = "castproof" + randomUUID().replaceAll("-", "") + ".slice";
  try {
    await run({ slice, total: 96 * MiB, limit: 72 * MiB });
  } finally {
    execFileSync("systemctl", ["--user", "stop", slice], { env });
  }
}

// Refuse to allocate unless both kernel limits are already in effect.
function workload(kind: "agent" | "ci", limits: Limits, script: string, report: scopes.MemoryReport = () => {}) {
  const check = `set -e
    dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    test "$(basename "$(dirname "$dir")")" = ${limits.slice}
    test "$(cat "$dir/memory.max")" = ${limits.limit}
    test "$(cat "$dir/../memory.max")" = ${limits.total}
    test "$(cat "$dir/memory.swap.max")" = 0
    test "$(cat "$dir/memory.oom.group")" = ${kind === "ci" ? 1 : 0}
    set +e`;
  return spawnScoped(kind, "bash", ["-c", check + "\n" + script], {
    stdio: ["pipe", "pipe", "inherit"],
  }, report, limits);
}
const hog = (mb: number) => `python3 -c 'x=bytearray(${mb}*1024*1024)'`;
real("a killed test leaves its agent alive and names the victim", () => isolated(async limits => {
  const child = workload("agent", limits, hog(80) + "; echo survived; sleep .3");
  const [status] = await once(child, "exit");
  expect(status).toBe(0);
  expect(await child.memoryResult).toContain("python3");
}), 15000);

real("Local CI loses the entire group and reports the cap", () => isolated(async limits => {
  const child = workload("ci", limits, hog(80) + "; echo survived");
  const [, signal] = await once(child, "exit");
  expect(["SIGTERM", "SIGKILL"]).toContain(signal);
  expect(await child.memoryResult).toContain("0.07 GiB");
}), 15000);

real("CI and an agent below their own limits hit the shared slice after admission", () => isolated(async limits => {
  const first = workload("ci", limits, "python3 -c 'x=bytearray(34*1024*1024); print(1,flush=True); import sys; sys.stdin.read()'");
  try {
    await once(first.stdout!, "data");
    const second = workload("agent", limits, hog(56) + "; sleep .3");
    await once(second, "exit");
    expect(await second.memoryResult).toContain("shared limit");
  } finally { first.stdin!.end(); await first.memoryResult; }
}), 15000);

real("placing a new tmux shell preserves the pane pid, tty, env and kill path", () => isolated(async limits => {
  const dir = mkdtempSync(join(tmpdir(), "pane-"));
  const tmux = (args: string[]) => execFileSync("tmux", ["-L", limits.slice, "-f", "/dev/null", ...args],
    { encoding: "utf8", env: { ...env, MARKER: "ok", TMUX: "" } }).trim();
  const info = () => tmux(["display-message", "-p", "-t", "proof", "#{pane_pid} #{pane_tty}"]);
  let running = false;
  try {
    tmux(["new-session", "-d", "-s", "proof", "exec bash --norc"]);
    running = true;
    const before = info();
    await scopePane("proof", tmux, () => {}, limits);
    expect(info()).toBe(before);
    const pid = before.split(" ")[0];
    expect(readFileSync("/proc/" + pid + "/cgroup", "utf8")).toContain(limits.slice);
    tmux(["send-keys", "-t", "proof", 'echo $$ $(tty) $MARKER > ' + dir + "/out", "Enter"]);
    for (let i = 0; i < 100 && !existsSync(dir + "/out"); i++) await Bun.sleep(10);
    expect(readFileSync(dir + "/out", "utf8").trim()).toBe(before + " ok");
    tmux(["kill-session", "-t", "proof"]);
    running = false;
    for (let i = 0; i < 100 && existsSync("/proc/" + pid); i++) await Bun.sleep(10);
    expect(existsSync("/proc/" + pid)).toBe(false);
  } finally {
    if (running) tmux(["kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  }
}), 15000);

real("the detached check watcher survives the agent in its own scope", () => isolated(async limits => {
  const dir = mkdtempSync(join(tmpdir(), "watch-proof-"));
  const entry = join(dir, "standin.ts");
  // Use the real watcher launcher with a stand-in entry point. No compiler runs.
  writeFileSync(entry, `
    import { readFileSync, writeFileSync } from "node:fs";
    if (process.argv[2] === "check-watch") {
      writeFileSync(import.meta.dir + "/group", readFileSync("/proc/self/cgroup"));
      await Bun.sleep(500);
      writeFileSync(import.meta.dir + "/alive", "yes");
    } else {
      const { startCheckProcess } = await import(${JSON.stringify(join(import.meta.dir, "check.ts"))});
      startCheckProcess(import.meta.dir, { name: "proof", tsconfig: "fake" });
    }
  `);
  try {
    const child = spawnScoped("agent", process.execPath, [entry], {
      stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CODECAST_DIR: dir, HOME: dir },
    }, undefined, { ...limits, total: 256 * MiB, limit: 192 * MiB });
    expect((await once(child, "exit"))[0]).toBe(0);
    for (let i = 0; i < 300 && !existsSync(dir + "/alive"); i++) await Bun.sleep(10);
    const group = readFileSync(dir + "/group", "utf8");
    expect(group).toContain("/cast-shared-");
    expect(group).not.toContain(limits.slice);
    expect(readFileSync(dir + "/alive", "utf8")).toBe("yes");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}), 15000);

real("CI waits while a busy agent uses the slice and fits after it exits", () => isolated(async limits => {
  const dir = "/sys/fs/cgroup/user.slice/user-" + process.getuid!() + ".slice/user@" + process.getuid!() + ".service/" + limits.slice;
  const agent = workload("agent", limits, "python3 -c 'x=bytearray(34*1024*1024); print(1,flush=True); import sys; sys.stdin.read()'");
  try {
    await once(agent.stdout!, "data");
    expect(ciPlaces(limits, dir)).toBe(0);
    const { takeMachineSlot } = await import("./machineSlot.js");
    const available = scopes.ciPlaces;
    const probe = spyOn(scopes, "ciPlaces").mockImplementation(() => available(limits, dir));
    let waited = "";
    try {
      const slot = await takeMachineSlot("local_ci", {
        waitMs: 4000, what: "proof", onWait: why => { waited = why; agent.stdin!.end(); },
      });
      slot.release?.();
      expect(slot.release).toBeFunction();
      expect(waited).toContain("shared memory limit");
    } finally { probe.mockRestore(); }
  } finally {
    if (!agent.stdin!.writableEnded) agent.stdin!.end();
    await agent.memoryResult;
  }
  expect(ciPlaces(limits, dir)).toBe(1);
}), 15000);

real("the agent process itself can be identified after a memory kill", () => isolated(async limits => {
  const child = workload("agent", limits, "exec " + hog(80));
  const [, signal] = await once(child, "exit");
  expect(signal).toBe("SIGKILL");
  expect(await child.memoryResult).toContain("python3 (pid " + child.pid + ")");
}), 15000);

real("Local CI records the memory failure in the station output", () => isolated(async limits => {
  const { executeCommand } = await import("./workflow/commandStation.js");
  const start = scopes.spawnScoped;
  const launch = spyOn(scopes, "spawnScoped").mockImplementation((kind, command, args, options, report) =>
    start(kind, command, args, options, report, limits));
  try {
    const context: Record<string, string> = {};
    const script = `dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
      test "$(basename "$(dirname "$dir")")" = ${limits.slice} || exit 2
      test "$(cat "$dir/memory.max")" = ${limits.limit} || exit 2
      ${hog(80)}
      echo survived`;
    const outcome = await executeCommand({
      id: "proof", type: "command", shape: "parallelogram", label: "Local CI", machine_slot: "local_ci", script,
    }, context, tmpdir());
    expect(outcome).toBe("failure");
    expect(context["proof.output"]).toContain("0.07 GiB");
    expect(context["proof.output"]).not.toContain("survived");
  } finally { launch.mockRestore(); }
}), 15000);

linux("placement needs a user manager that outlives the last login", () => {
  const dir = mkdtempSync(join(tmpdir(), "linger-"));
  try {
    if (existsSync(runtime + "/bus")) expect(scopes.managerProblem(dir)).toContain("loginctl enable-linger " + osUserName());
    writeFileSync(join(dir, osUserName()), "");
    expect(scopes.managerProblem(dir)).toBe(existsSync(runtime + "/bus") ? undefined : "This user has no systemd manager.");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

real("a kill says whether the agent itself is still there", () => isolated(async limits => {
  const heard: boolean[] = [];
  // Real agents are recognized by the name they run under.
  const child = workload("agent", limits, `(exec -a claude sleep 4) & ${hog(80)}; wait`, (_, alive) => heard.push(alive));
  await once(child, "exit");
  await child.memoryResult;
  const gone = workload("agent", limits, "exec -a claude " + hog(80), (_, alive) => heard.push(alive));
  await once(gone, "exit");
  await gone.memoryResult;
  expect(heard).toEqual([true, false]);
}), 15000);

real("a new launch raises a slice sized while the host was busy, and none lowers it", () => isolated(async limits => {
  const max = () => Number(readFileSync(`/sys/fs/cgroup/user.slice/user-${process.getuid!()}.slice/user@${process.getuid!()}.service/${limits.slice}/memory.max`, "utf8"));
  const seen: number[] = [];
  for (const total of [96, 160, 96]) {
    const child = spawnScoped("agent", "bash", ["-c", "read -r _"], { stdio: ["pipe", "ignore", "inherit"] }, undefined, { ...limits, total: total * MiB });
    for (let i = 0; i < 300 && !readFileSync("/proc/" + child.pid + "/cgroup", "utf8").includes(limits.slice); i++) await Bun.sleep(10);
    seen.push(max() / MiB);
    child.stdin!.end();
    await child.memoryResult;
  }
  expect(seen).toEqual([96, 160, 160]);
}), 15000);

real("the observer lets go of a scope that ends by itself", () => isolated(async limits => {
  const watches = () => readdirSync("/proc/self/fdinfo").reduce((sum, fd) => {
    try { return sum + (readFileSync("/proc/self/fdinfo/" + fd, "utf8").match(/^inotify wd/gm)?.length ?? 0); } catch { return sum; }
  }, 0);
  const before = watches();
  const child = spawn("sleep", ["1"], { stdio: "ignore" });
  // As scopePane does, nobody keeps the finish function.
  await scopes.placeNewProcess(child.pid!, "agent", () => {}, limits);
  expect(watches()).toBeGreaterThan(before);
  await once(child, "exit");
  for (let i = 0; i < 200 && watches() > before; i++) await Bun.sleep(10);
  expect(watches()).toBe(before);
}), 15000);

linux("only an explicit boolean opt-in enables new agents and Local CI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-off-"));
  const oldDir = process.env.CODECAST_DIR;
  const oldOverride = process.env.CAST_MEMORY_LIMITS;
  try {
    process.env.CODECAST_DIR = dir;
    delete process.env.CAST_MEMORY_LIMITS;
    const file = join(dir, "memory-limits.json");
    for (const raw of [undefined, "{}", "{", '{"enabled":"true"}', '{"enabled":1}', '{"enabled":false}']) {
      if (raw) writeFileSync(file, raw);
      for (const kind of ["agent", "ci"] as const) {
        expect(scopes.configuredLimits(kind)).toBeUndefined();
      }
    }
    writeFileSync(file, '{"enabled":true,"totalGiB":2}'); // pinned, so a busy host cannot decide this test
    expect(scopes.configuredLimits("agent")).toBeDefined();
    expect(scopes.configuredLimits("ci")).toBeDefined();
    process.env.CAST_MEMORY_LIMITS = "off";
    expect(scopes.configuredLimits("agent")).toBeUndefined();
    delete process.env.CAST_MEMORY_LIMITS;
    writeFileSync(file, '{"enabled":false}');
    const child = spawnScoped("agent", "/bin/true", [], { stdio: ["ignore", "pipe", "pipe"] });
    expect(child.memoryResult).toBeUndefined();
    expect((await once(child, "exit"))[0]).toBe(0);
  } finally {
    if (oldDir === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = oldDir;
    if (oldOverride === undefined) delete process.env.CAST_MEMORY_LIMITS;
    else process.env.CAST_MEMORY_LIMITS = oldOverride;
    rmSync(dir, { recursive: true, force: true });
  }
});

real("a normal signal does not create a memory error", () => isolated(async limits => {
  const child = workload("agent", limits, "kill -TERM $$");
  expect((await once(child, "exit"))[1]).toBe("SIGTERM");
  expect(await child.memoryResult).toBeUndefined();
}), 15000);

test("scope placement waits past a slow start and verifies membership at the deadline", async () => {
  for (const attachAt of [800, 5000, Infinity]) {
    let elapsed = 0;
    const delays: number[] = [];
    const attached = await scopes.waitForScope(
      () => elapsed >= attachAt,
      async ms => { delays.push(ms); elapsed += ms; },
    );
    expect(attached).toBe(Number.isFinite(attachAt));
    expect(elapsed).toBeGreaterThanOrEqual(Math.min(attachAt, 5000));
    expect(elapsed).toBeLessThanOrEqual(5000);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays.length).toBeLessThan(40);
  }
});

real("closing a vanished scope finds the agent killed after an earlier test", () => isolated(async limits => {
  const gate = join(tmpdir(), limits.slice);
  const child = workload("agent", limits, hog(80) + ` ; echo ready; while ! test -f "${gate}"; do sleep .01; done; exec ` + hog(80));
  const exited = once(child, "exit");
  await once(child.stdout!, "data");
  // Give even the polling observer time to report the first victim. Block
  // event delivery while the second victim and its cgroup disappear.
  await Bun.sleep(2000);
  writeFileSync(gate, "");
  Bun.sleepSync(1200);
  rmSync(gate);
  expect((await exited)[1]).toBe("SIGKILL");
  expect(await child.memoryResult).toContain("(pid " + child.pid + ")");
}), 15000);

test("a release or a landing leaves the daemon's group only where the sessions share it", () => {
  const daemon = "0::/system.slice/codecast-daemon.service";
  expect(scopes.shipsAmongSessions(daemon, false)).toBe(true);
  expect(scopes.shipsAmongSessions(daemon, true)).toBe(false);
  expect(scopes.shipsAmongSessions("0::/user.slice/user-1000.slice/session-3.scope", false)).toBe(false);
  expect(scopes.shipsAmongSessions("0::/user.slice/user-1000.slice/user@1000.service/codecastship.slice/cast-ship-1.scope", false)).toBe(false);
});

real("a release keeps running when a child of it is killed for memory, in a group with more CPU than the rest", async () => {
  const child = spawn("bash", ["-c", "read -r; " + hog(80) + "; echo child $?; sleep .3"], { stdio: ["pipe", "pipe", "inherit"] });
  let output = "";
  child.stdout!.on("data", (b) => { output += String(b); });
  const exit = once(child, "exit");
  expect(await scopes.enterShipShare(child.pid!)).toBe(true);
  const group = readFileSync("/proc/" + child.pid + "/cgroup", "utf8").trim().slice("0::".length);
  expect(group).toMatch(/\/codecastship\.slice\/cast-ship-[a-f0-9-]+\.scope$/);
  expect(readFileSync("/sys/fs/cgroup" + group + "/../cpu.weight", "utf8").trim()).toBe("1000");
  execFileSync("systemctl", ["--user", "set-property", "--runtime", group.split("/").at(-1)!, "MemoryMax=64M", "MemorySwapMax=0"], { env });
  child.stdin!.end("go\n");
  expect(await exit).toEqual([0, null]);
  expect(output.trim()).toBe("child 137");
}, 15000);
