import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { osUserName } from "./agentEnv.js";
import { execFileSync, spawn } from "./proc.js";
import { isMachineDeliveredMessage, isMemoryNoticeClientId } from "@codecast/shared/contracts";
import * as scopes from "./memoryScope.js";
import { ciPlaces, configuredLimits, memoryLimits, killedProcess, scopePane, scopeProperties, sessionLimits, spawnScoped, type Limits } from "./memoryScope.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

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
    enqueueUserMessage: async () => { throw new Error("nothing here is for the agent"); },
  };
  await scopes.reportMemoryKill(sync, "c1", "Linux killed python3.", true);
  await scopes.reportMemoryKill(sync, "c1", "Linux killed claude.", false);
  await scopes.reportMemoryKill(sync, "c1", "Codecast ends nothing.", undefined);
  expect(calls).toEqual([
    ["line", "system", "Linux killed python3. The agent is still running."],
    ["error", "c1", "Linux killed claude.", { force: true }],
    ["line", "system", "Codecast ends nothing."],
  ]);
});

test("an agent that works on is told what was ended, as codecast, and people read it once", async () => {
  const sent: string[][] = [], lines: string[] = [];
  let answer: () => Promise<string | null> = async () => "m1";
  const sync = {
    addMessage: async (message: { content: string }) => { lines.push(message.content); },
    setSessionError: async (_: string, message?: string) => { lines.push("error: " + message); },
    enqueueUserMessage: async (...args: unknown[]) => { sent.push(args as string[]); return answer(); },
  };
  const ended = ["Codecast ended bun.", true, "It will meet the same limit."] as const;
  await scopes.reportMemoryKill(sync, "c1", ...ended);
  expect(sent[0]!.slice(0, 2)).toEqual(["c1", '<session-message from="unknown" name="codecast" intent="inform">\nCodecast ended bun. It will meet the same limit.\n</session-message>']);
  expect(sent[0]!.length).toBe(3); // never marked as a person's
  expect(isMachineDeliveredMessage(sent[0]![1])).toBe(true);
  expect(isMemoryNoticeClientId(sent[0]![2])).toBe(true);
  expect(lines).toEqual([]);
  // The next ended branch is news of its own.
  await scopes.reportMemoryKill(sync, "c1", ...ended);
  expect(sent[1]![2]).not.toBe(sent[0]![2]!);

  // What the agent cannot be told, people still read.
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (answer of [async () => null, async () => { throw new Error("offline"); }]) await scopes.reportMemoryKill(sync, "c1", ...ended);
  } finally { warned.mockRestore(); }
  expect(lines.splice(0)).toEqual(Array(2).fill("Codecast ended bun. The agent is still running."));
  sent.length = 0;
  await scopes.reportMemoryKill(sync, "c1", ended[0], false, ended[2]); // a message would start the agent again
  await scopes.reportMemoryKill(sync, "c1", ended[0], undefined, ended[2]);
  expect([sent, lines]).toEqual([[], ["error: Codecast ended bun.", "Codecast ended bun."]]);
});

test("every place that reports a memory kill hands the agent's part on", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
  const calls = ["daemon.ts", "taskScheduler.ts"].flatMap((file) => read(file).match(/reportMemoryKill\(ownLines.*/g) ?? []);
  expect(calls.length).toBe(4);
  for (const call of calls) expect(call).toContain(", ...news)");
  expect(read("claudeSdk/backend.ts")).toContain("memoryError: (...news) => this.deps.memoryError?.(conversationId, ...news)");
});

test("match a kernel victim only to its own scope", () => {
  const lines = "oom_memcg=/jobs,task_memcg=/jobs/one.scope,task=bun,pid=12,uid=1000\n" +
    "oom_memcg=/jobs/two.scope,task_memcg=/jobs/two.scope,task=python,pid=17,uid=1000";
  expect(killedProcess(lines, "one.scope")).toEqual({ name: "bun", pid: 12, aggregate: true });
  expect(killedProcess(lines, "three.scope")).toBeUndefined();
});

test("a session's thread limit and soft memory limit each hold alone, and a wrong one is refused out loud", () => {
  const refused: string[] = [];
  const own = (config: Parameters<typeof sessionLimits>[0], hard?: number) => sessionLimits(config, 32 * GiB, hard, message => { refused.push(message); });
  expect(own({})).toEqual({ soft: undefined, tasks: undefined });
  expect(own({ agentThreads: 128 })).toEqual({ soft: undefined, tasks: 128 });
  expect(own({ agentSoftGiB: 2.5 })).toEqual({ soft: 2.5 * GiB, tasks: undefined });
  expect(own({ agentSoftGiB: 7.5, agentThreads: 900 }, 8 * GiB)).toEqual({ soft: 7.5 * GiB, tasks: 900 });
  expect(refused).toEqual([]);
  for (const agentThreads of [127, 0, -1, 200.5, "900", null, Infinity] as number[]) expect(own({ agentThreads, agentSoftGiB: 4 })).toEqual({ soft: 4 * GiB, tasks: undefined });
  expect(refused.length).toBe(7);
  expect(refused[0]).toBe("Ignoring agentThreads 127 in memory-limits.json. It must be a whole number of at least 128.");
  refused.length = 0;
  for (const agentSoftGiB of [1.9, 32, "4", null] as number[]) expect(own({ agentSoftGiB, agentThreads: 900 })).toEqual({ soft: undefined, tasks: 900 });
  for (const agentSoftGiB of [8, 9]) expect(own({ agentSoftGiB }, 8 * GiB).soft).toBeUndefined();
  expect(refused.length).toBe(6);
  expect(refused[1]).toContain("below 32.00 GiB, the memory of this host.");
  expect(refused[4]).toContain("below 8.00 GiB, the hard limit of an agent session.");
});

test("systemd is handed only the limits that are set", () => {
  const slice = ["Slice", "s", "x.slice"];
  const lives = ["OOMPolicy", "s", "continue"];
  const tasks = ["TasksMax", "t", "900"];
  const soft = ["MemoryHigh", "t", String(4 * GiB)];
  const noSwap = ["MemorySwapMax", "t", "0"];
  const hard = [["MemoryMax", "t", String(8 * GiB)], noSwap];
  const none = { slice: "x.slice", total: 0, limit: 0 };
  const both = { ...none, total: 16 * GiB, limit: 8 * GiB };
  expect(scopeProperties("agent", { ...none, tasks: 900 })).toEqual([slice, tasks, lives]);
  expect(scopeProperties("agent", { ...none, soft: 4 * GiB })).toEqual([slice, noSwap, soft, lives]);
  expect(scopeProperties("agent", { ...none, soft: 4 * GiB, tasks: 900 })).toEqual([slice, noSwap, soft, tasks, lives]);
  expect(scopeProperties("agent", both)).toEqual([slice, ...hard, lives]);
  expect(scopeProperties("agent", { ...both, soft: 4 * GiB, tasks: 900 })).toEqual([slice, ...hard, soft, tasks, lives]);
  expect(scopeProperties("ci", both)).toEqual([slice, ...hard, ["OOMPolicy", "s", "kill"]]);
  expect(scopeProperties("ci", none)).toEqual([slice, lives]);
  expect(scopeProperties("shared", none)).toEqual([]);
});

const linux = test.skipIf(process.platform !== "linux");
const userManager = test.skipIf(process.platform !== "linux" || !!scopes.managerProblem());

/** Runs with this memory-limits.json as the machine's. */
async function withSettings(config: object, run: (dir: string) => unknown) {
  const dir = mkdtempSync(join(tmpdir(), "session-limits-"));
  const old = { CODECAST_DIR: process.env.CODECAST_DIR, CAST_MEMORY_LIMITS: process.env.CAST_MEMORY_LIMITS };
  try {
    process.env.CODECAST_DIR = dir;
    delete process.env.CAST_MEMORY_LIMITS;
    writeFileSync(join(dir, "memory-limits.json"), JSON.stringify(config));
    await run(dir);
  } finally {
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}
const service = "0::/system.slice/codecast-daemon.service";
const limitedSession = "0::/user.slice/user-1000.slice/user@1000.service/codecastsessions.slice/cast-agent-1a.scope";

linux("a session's own limits need no hard limits, and nothing takes them for hard ones", async () => {
  for (const [config, own] of [[{ agentThreads: 900 }, { tasks: 900 }], [{ agentSoftGiB: 2 }, { soft: 2 * GiB }]] as const) {
    await withSettings(config, () => {
      const limits = configuredLimits("agent", service)!;
      expect(limits).toMatchObject({ total: 0, limit: 0, ...own });
      // `cast queue` and admission read this slice as the hard limits.
      expect(limits.slice).not.toBe(basename(scopes.sliceDir));
      expect(configuredLimits("ci", service)).toBeUndefined();
      expect(ciPlaces()).toBe(Infinity);
      process.env.CAST_MEMORY_LIMITS = "off"; // the switch of the hard limits
      expect(configuredLimits("agent", service)).toMatchObject(own);
    });
  }
  await withSettings({ enabled: true, totalGiB: 3, agentSoftGiB: 2, agentThreads: 900 }, () => {
    expect(configuredLimits("agent", service)).toEqual({ slice: basename(scopes.sliceDir), total: 3 * GiB, limit: 3 * GiB, soft: 2 * GiB, tasks: 900 });
    const ci = configuredLimits("ci", service)!;
    expect([ci.soft, ci.tasks]).toEqual([undefined, undefined]);
  });
});

linux("a host with no room for the shared slice keeps a session's own limits", async () => {
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await withSettings({ enabled: true, agentSoftGiB: 2, agentThreads: 900 }, () => {
      expect(configuredLimits("agent", service, 4 * GiB)).toMatchObject({ total: 0, limit: 0, soft: 2 * GiB, tasks: 900 });
      expect(configuredLimits("ci", service, 4 * GiB)).toBeUndefined();
    });
  } finally { warned.mockRestore(); }
});

linux("Local CI and shared watchers leave the scope of a session with limits of its own", async () => {
  await withSettings({ agentThreads: 900 }, () => {
    const ci = configuredLimits("ci", limitedSession)!;
    expect(ci).toEqual({ slice: "app.slice", total: 0, limit: 0 });
    expect(ciPlaces(ci)).toBe(Infinity);
    expect(configuredLimits("shared", limitedSession)).toMatchObject({ total: 0, limit: 0 });
    expect(configuredLimits("shared", service)).toBeUndefined();
  });
});

userManager("the launch asks for one scope and no slice, and a refusal still starts the agent", () => withSettings({ agentThreads: 900, agentSoftGiB: 2 }, async dir => {
  const asked = join(dir, "asked");
  writeFileSync(join(dir, "busctl"), `#!/bin/sh\necho "$@" >> "${asked}"\nexit 1\n`);
  chmodSync(join(dir, "busctl"), 0o755);
  const oldPath = process.env.PATH;
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    process.env.PATH = dir + ":" + oldPath;
    const child = spawnScoped("agent", "/bin/sh", ["-c", "echo $$"], { stdio: ["ignore", "pipe", "inherit"] }, undefined, configuredLimits("agent", service));
    let output = "";
    child.stdout!.on("data", data => { output += data; });
    await once(child, "close");
    expect(output).toBe(child.pid + "\n");
    expect(await child.memoryResult).toBeUndefined();
    const calls = readFileSync(asked, "utf8").trim().split("\n");
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatch(/ cast-agent-[a-f0-9-]+\.scope fail 6 /);
    expect(calls[0]).toEndWith(` PIDs au 1 ${child.pid} Slice s codecastsessions.slice MemorySwapMax t 0 MemoryHigh t ${2 * GiB} TasksMax t 900 OOMPolicy s continue 0`);
    expect(String(warned.mock.calls)).toContain("Starting agent without isolation.");
  } finally { process.env.PATH = oldPath; warned.mockRestore(); }
}));

/** A scope's files as the kernel writes them, with a process in it that counts as an agent unless `gone`. */
async function fakeScope(run: (put: (file: string, text: string) => void, watch: (limits: Partial<Limits>) => () => Promise<string | undefined>, heard: unknown[][]) => Promise<void>, gone = false) {
  const dir = mkdtempSync(join(tmpdir(), "fake-scope-"));
  const agent = spawn("bash", ["-c", "exec -a claude sleep 60"], { stdio: "ignore" });
  const heard: unknown[][] = [];
  const put = (file: string, text: string) => writeFileSync(join(dir, file), text + "\n");
  try {
    await pollUntil(() => scopes.readProcess(agent.pid!)?.client === "claude", "the stand-in agent");
    put("cgroup.events", "populated 1\nfrozen 0");
    put("cgroup.procs", gone ? "" : String(agent.pid));
    put("memory.events", "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0");
    put("pids.events", "max 0");
    await run(put, limits => scopes.observe(dir, "cast-agent-" + randomUUID() + ".scope", { slice: "x.slice", total: 0, limit: 0, ...limits }, (...args) => heard.push(args)), heard);
  } finally { agent.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
}
const pressure = (full: number) => `some avg10=99.00 avg60=9.00 avg300=1.00 total=1\nfull avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=1`;
const threadLine = ["This session reached its limit of 900 threads. New programs in it fail with \"cannot fork\" until others in it end.", true];
const softLine = ["This session is above its soft memory limit of 2.00 GiB, so Linux is slowing it down. If that goes on for 30 seconds, Codecast ends the programs in it that use the most memory.", true];

linux("a reached thread limit is one line however many starts fail", () => fakeScope(async (put, watch, heard) => {
  put("pids.peak", "900");
  const finish = watch({ tasks: 900 });
  expect(heard).toEqual([]);
  put("pids.events", "max 1");
  await pollUntil(() => heard.length > 0, "the thread line");
  put("pids.events", "max 4000");
  expect(await finish()).toBeUndefined();
  expect(heard).toEqual([threadLine]);
}));

linux("a limit further up, a scope without one, and a session whose agent left say nothing", async () => {
  await fakeScope(async (put, watch, heard) => {
    put("pids.events", "max 7");
    put("pids.peak", "300");
    await watch({ tasks: 900 })();
    put("pids.peak", "900");
    await watch({})();
    expect(heard).toEqual([]);
  });
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await fakeScope(async (put, watch, heard) => {
      put("pids.events", "max 7");
      await watch({ tasks: 900 })();
      expect(heard).toEqual([]);
      expect(String(warned.mock.calls)).toContain("limit of 900 threads");
    }, true);
  } finally { warned.mockRestore(); }
});

linux("a loop that keeps failing at the thread limit costs the daemon no further reads", () => fakeScope(async (put, watch) => {
  const watches = () => readdirSync("/proc/self/fdinfo").reduce((sum, fd) => {
    try { return sum + (readFileSync("/proc/self/fdinfo/" + fd, "utf8").match(/^inotify wd/gm)?.length ?? 0); } catch { return sum; }
  }, 0);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  const before = watches();
  try {
    const finish = watch({ tasks: 900 });
    const both = watches();
    put("pids.events", "max 1");
    await pollUntil(() => warned.mock.calls.length > 0, "the line in the log");
    await pollUntil(() => watches() < both, "the thread counter to be let go");
    expect(watches()).toBeGreaterThan(before); // the scope's end is still watched
    for (let i = 2; i < 12; i++) { put("pids.events", "max " + i); await Bun.sleep(5); }
    await finish();
    expect(warned.mock.calls.length).toBe(1);
  } finally { warned.mockRestore(); }
}, true));

linux("a session whose agent cannot be told hears why nothing is ended", () => fakeScope(async (put, watch, heard) => {
  let high = 1;
  const rise = setInterval(() => put("memory.events", `high ${high++}`), 100);
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  put("memory.pressure", pressure(80));
  const finish = watch({ soft: 64 * MiB, patience: { first: 500, again: 500 } });
  try {
    await pollUntil(() => heard.length > 0, "the explanation", { ms: 10_000 });
    await finish();
    expect(heard).toEqual([["This session stays above its soft memory limit. Codecast cannot tell which of its programs is the agent, so it ends none of them.", undefined]]);
  } finally { clearInterval(rise); warned.mockRestore(); }
}, true), 20_000);

linux("a soft limit is reported once it costs time, and never for file cache alone", async () => {
  await fakeScope(async (put, watch, heard) => {
    put("memory.events", "high 5000\noom_kill 0");
    put("memory.pressure", pressure(4)); // cache: the counter rises, hardly any time is lost
    const finish = watch({ soft: 2 * GiB });
    put("memory.pressure", pressure(80)); // pressure from elsewhere: the counter stands still
    await finish();
    expect(heard).toEqual([]);
  });
  await fakeScope(async (put, watch, heard) => {
    put("memory.events", "high 5000\noom_kill 0");
    put("memory.pressure", pressure(80));
    const finish = watch({ soft: 2 * GiB });
    put("memory.events", "high 9000\noom_kill 3"); // a kill by the whole machine is no limit of this session
    expect(await finish()).toBeUndefined();
    expect(heard).toEqual([softLine]);
  });
});

linux("a program Linux kills is told to its agent, and the same one killed again soon is only a line", () => fakeScope(async (put, watch, heard) => {
  const bin = mkdtempSync(join(tmpdir(), "fake-journal-")), path = process.env.PATH;
  const kill = (count: number, name: string, by = "/x.slice/$unit") => {
    writeFileSync(join(bin, "journalctl"), `#!/bin/sh\nfor last; do :; done\nunit=\${last##*/}\necho "oom_memcg=${by},task_memcg=/x.slice/$unit,task=${name},pid=${count},uid=1000"\n`, { mode: 0o755 });
    put("memory.events", "high 0\noom_kill " + count);
  };
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = bin + ":" + path;
  try {
    const finish = watch({ limit: GiB, total: 2 * GiB });
    for (const [i, [name, by]] of ([["bun"], ["bun"], ["tsc"], ["python3", "/x.slice"]] as const).entries()) {
      kill(i + 1, name, by);
      await pollUntil(() => heard.length > i, "the kill of " + name, { ms: 10_000 });
    }
    await finish();
    const own = "The same program will meet the same limit if it is started again unchanged.";
    expect(heard.map(([line, alive, advice]) => [String(line).split(" ")[2], alive, advice])).toEqual([
      ["bun", true, own], ["bun", true, undefined], ["tsc", true, own], ["python3", true, expect.stringContaining("while other sessions use as much")],
    ]);
  } finally { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); }
}), 30_000);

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
  const heard: (boolean | undefined)[] = [];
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
  // A session's own limits must not hold back what it ships. Its hard limit still does.
  for (const limitsOn of [false, true]) {
    expect(scopes.shipsAmongSessions(limitedSession, limitsOn)).toBe(true);
    expect(scopes.shipsAmongSessions(limitedSession.replace("codecastsessions", "codecastwork"), limitsOn)).toBe(false);
  }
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

linux("a session held back long enough loses its heaviest branch, once, and its agent stays", async () => {
  const hogs = spawn("bash", ["-c", `x=$(head -c 30000000 /dev/zero | tr "\\0" x); sleep 300 & wait`], { stdio: "ignore", detached: true });
  const dir = mkdtempSync(join(tmpdir(), "held-scope-"));
  // Named like this test's own cgroup, so the guards see real membership.
  const scope = join(dir, basename(readFileSync("/proc/self/cgroup", "utf8").trim()) || "root");
  mkdirSync(scope);
  const agent = spawn("bash", ["-c", "exec -a claude sleep 300"], { stdio: "ignore" });
  const put = (file: string, text: string) => writeFileSync(join(scope, file), text + "\n");
  const heard: unknown[][] = [];
  let high = 1;
  const rise = setInterval(() => put("memory.events", `high ${high++}`), 100);
  try {
    const sleeper = () => readFileSync(`/proc/${hogs.pid}/task/${hogs.pid}/children`, "utf8").trim();
    await pollUntil(() => scopes.readProcess(agent.pid!)?.client === "claude" && /^\d+$/.test(sleeper()) && scopes.readProcess(Number(sleeper()))?.name === "sleep", "the stand-ins");
    put("cgroup.events", "populated 1");
    put("cgroup.procs", [agent.pid, hogs.pid, sleeper()].join("\n"));
    put("memory.events", "high 0");
    put("memory.pressure", pressure(80));
    const finish = scopes.observe(scope, "held.scope", { slice: "x.slice", total: 0, limit: 0, soft: 64 * MiB, patience: { first: 2500, again: 1000 } }, (...args) => heard.push(args));
    await pollUntil(() => heard.length > 0, "the slowdown line");
    await Bun.sleep(1000);
    expect(hogs.exitCode ?? hogs.signalCode).toBeNull(); // a short peak ends nothing
    await pollUntil(() => heard.length > 1, "the ended branch", { ms: 10_000 });
    expect(hogs.signalCode).toBe("SIGTERM");
    await pollUntil(() => heard.length > 2, "the next look", { ms: 10_000 });
    await finish();
    expect(heard[1]![0]).toMatch(/^Codecast ended 2 programs that used 0\.0[2-9] GiB together, most of it bash, because this session stayed above its soft memory limit of 0\.06 GiB\.$/);
    expect(heard[1]!.slice(1)).toEqual([true, "The same program will meet the same limit if it is started again unchanged."]);
    expect(heard[2]).toEqual(["This session stays above its soft memory limit. The agent itself holds most of the memory, so Codecast ends nothing.", true]);
    expect(heard.length).toBe(3);
    expect(agent.exitCode ?? agent.signalCode).toBeNull();
  } finally {
    clearInterval(rise);
    agent.kill("SIGKILL");
    try { process.kill(-hogs.pid!, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

linux("pressure that lets go in between ends nothing", () => fakeScope(async (put, watch, heard) => {
  let high = 1;
  const rise = setInterval(() => put("memory.events", `high ${high++}`), 100);
  put("memory.pressure", pressure(80));
  // No agent shares this made-up scope with a large branch, so a look that came too early would say so.
  const finish = watch({ soft: 64 * MiB, patience: { first: 2500, again: 1000 } });
  try {
    for (let i = 0; i < 2; i++) {
      await Bun.sleep(1500);
      put("memory.pressure", pressure(3));
      await Bun.sleep(1100);
      put("memory.pressure", pressure(80));
    }
    await finish();
    expect(heard.length).toBe(1);
  } finally { clearInterval(rise); }
}), 20_000);

linux("a new daemon watches the sessions with a soft limit that an earlier one started, if its settings have one", async () => {
  const root = mkdtempSync(join(tmpdir(), "adopt-")) + "/";
  const make = (slice: string, unit: string, high: string) => {
    mkdirSync(root + slice + "/" + unit, { recursive: true });
    for (const [file, text] of [["memory.high", high], ["cgroup.events", "populated 1"], ["memory.events", "high 0"], ["cgroup.procs", ""]]) writeFileSync(root + slice + "/" + unit + "/" + file, text + "\n");
  };
  make("codecastsessions.slice", "cast-agent-a1.scope", String(2 * GiB));
  make("codecastsessions.slice", "cast-agent-a2.scope", "max");
  make("codecastwork.slice", "cast-agent-a3.scope", String(2 * GiB));
  make("codecastwork.slice", "cast-ci-a4.scope", String(2 * GiB));
  try {
    await withSettings({ agentThreads: 900 }, () => expect(scopes.adoptScopes(() => {}, root)).toBe(0));
    await withSettings({ agentSoftGiB: 2 }, () => {
      expect(scopes.adoptScopes(() => {}, root)).toBe(2);
      expect(scopes.adoptScopes(() => {}, root)).toBe(0); // each has one observer
    });
  } finally { rmSync(root, { recursive: true, force: true }); await Bun.sleep(1100); } // the observers let go of scopes that are gone
});

const ownLimits = (limits: Limits): Limits => ({ slice: limits.slice, total: 0, limit: 0 });
// Prints what the kernel holds for this scope and its slice, then waits for a line.
const showLimits = `dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
  echo $(cat "$dir/pids.max" "$dir/memory.high" "$dir/memory.max" "$dir/memory.swap.max" "$dir/../memory.max" "$dir/../memory.high")
  (exec -a claude sleep 60) &
  read -r _
`;
function collect(child: ReturnType<typeof spawnScoped>) {
  const out = { text: "" };
  child.stdout!.on("data", data => { out.text += data; });
  return out;
}

real("a loop that reaches its thread limit fails alone, and the session beside it still starts programs", () => isolated(async limits => {
  const heard: unknown[][] = [];
  const own = { ...ownLimits(limits), tasks: 40 };
  const loop = spawnScoped("agent", "bash", ["-c", showLimits + `exec python3 -c '
import os, time
failed = 0
for _ in range(200):
    try:
        if os.fork() == 0: time.sleep(60); os._exit(0)
    except BlockingIOError: failed += 1
print("failed", failed, flush=True)
time.sleep(60)'`], { stdio: ["pipe", "pipe", "inherit"] }, (...args) => heard.push(args), own);
  const seen = collect(loop);
  loop.stdin!.write("go\n");
  await pollUntil(() => /failed \d+/.test(seen.text), "the loop to fail");
  expect(seen.text).toStartWith("40 max max max max max\n");
  // 40 threads hold the loop, its stand-in agent and 38 children.
  expect(seen.text).toContain("failed 162");
  const beside = spawnScoped("agent", "bash", ["-c", "for i in $(seq 50); do /bin/true || exit 1; done; echo fine"], { stdio: ["ignore", "pipe", "inherit"] }, (...args) => heard.push(args), own);
  const besideSeen = collect(beside);
  expect((await once(beside, "close"))[0]).toBe(0);
  expect(besideSeen.text).toBe("fine\n");
  expect(loop.exitCode).toBeNull();
  await pollUntil(() => heard.length > 0, "the thread line");
  await Bun.sleep(500);
  expect(heard.length).toBe(1);
  expect(heard[0]![0]).toContain("limit of 40 threads");
}), 30000);

real("a loop above its soft limit is slowed and not killed, and the session beside it runs at normal speed", () => isolated(async limits => {
  const heard: unknown[][] = [];
  const own = { ...ownLimits(limits), soft: 64 * MiB, patience: { first: 600_000, again: 600_000 } };
  const fill = `python3 -c 'x = [bytearray(b"x") * (1 << 20) for _ in range(300)]; print("filled", flush=True)'`;
  const loop = spawnScoped("agent", "bash", ["-c", showLimits + fill], { stdio: ["pipe", "pipe", "inherit"] }, (...args) => heard.push(args), own);
  const seen = collect(loop);
  await pollUntil(() => seen.text.includes("\n"), "the loop's scope");
  expect(seen.text).toMatch(new RegExp(`^\\S+ ${64 * MiB} max 0 max max\\n$`)); // the first is systemd's own default
  loop.stdin!.write("go\n");
  await pollUntil(() => heard.length > 0, "the slowdown line", { ms: 40_000 });
  const started = performance.now();
  const beside = spawnScoped("agent", "bash", ["-c", fill], { stdio: ["ignore", "pipe", "inherit"] }, (...args) => heard.push(args), { ...own, soft: GiB });
  const besideSeen = collect(beside);
  expect((await once(beside, "close"))[0]).toBe(0);
  expect(besideSeen.text).toBe("filled\n");
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(loop.exitCode).toBeNull();
  expect(seen.text).not.toContain("filled");
  expect(heard).toEqual([["This session is above its soft memory limit of 0.06 GiB, so Linux is slowing it down. If that goes on for 600 seconds, Codecast ends the programs in it that use the most memory.", true]]);
}), 60000);

real("a loop above its soft limit is ended whole, and the agent and its quiet child live", () => isolated(async limits => {
  const heard: unknown[][] = [];
  const own = { ...ownLimits(limits), soft: 96 * MiB, patience: { first: 3000, again: 2000 } };
  // The stand-in agent is the scope's first process, as the launcher starts it, with a quiet child and a loop beside it.
  const script = `sleep 300 & echo quiet $!
    (while :; do python3 -c 'import time; x = bytearray(b"x") * (24 << 20); time.sleep(300)' & sleep .3; done) & echo loop $!
    exec -a claude sleep 300`;
  const child = spawnScoped("agent", "bash", ["-c", script], { stdio: ["ignore", "pipe", "inherit"] }, (...args) => heard.push(args), own);
  const seen = collect(child);
  try {
    await pollUntil(() => /loop \d+\n/.test(seen.text), "the loop to start");
    const [quiet, loop] = ["quiet", "loop"].map(name => Number(new RegExp(name + " (\\d+)").exec(seen.text)![1]));
    const dir = "/sys/fs/cgroup" + readFileSync("/proc/" + child.pid + "/cgroup", "utf8").trim().slice(3);
    const members = () => readFileSync(dir + "/cgroup.procs", "utf8").trim().split("\n").map(Number).sort((a, b) => a - b);
    await pollUntil(() => heard.some(([line]) => String(line).startsWith("Codecast ended")), "the loop to be ended", { ms: 60_000 });
    await pollUntil(() => members().length === 2, "only the agent and its child to be left");
    expect(members()).toEqual([child.pid!, quiet!].sort((a, b) => a - b));
    // The stand-in agent never collects its dead children, so the loop may stay listed as a zombie.
    expect(scopes.readProcess(loop!)?.state ?? "Z").toBe("Z");
    expect(heard[0]![0]).toContain("slowing it down");
    expect(heard[1]![0]).toMatch(/^Codecast ended \d+ programs that used 0\.\d+ GiB together, most of it python3, /);
    await Bun.sleep(3000); // nothing more goes once the pressure is gone
    expect(heard.length).toBe(2);
    expect(heard.map(([, alive]) => alive)).toEqual([true, true]);
  } finally { child.kill("SIGKILL"); }
}), 90000);
