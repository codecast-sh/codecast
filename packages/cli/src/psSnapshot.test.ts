import { afterAll, describe, expect, it } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecArgs, darwinProcess, darwinProcesses, YOUNG_PROCESS_MS, type DarwinProcess } from "./darwinProcess.js";
import { createPsSnapshots, mayBeAgent, nativePsLines, psOne, psTableMaxAge, PS_AUX, PS_PARENTS, PS_PARENTS_ARGS } from "./psSnapshot.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const refuse = async (cmd: string): Promise<{ stdout: string }> => { throw new Error(`ran ${cmd}`); };
const dir = mkdtempSync(join(tmpdir(), "ps-snapshot-"));
const child = spawn("/bin/sleep", ["600"], { stdio: "ignore" });
afterAll(() => { child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

describe.if(process.platform === "darwin")("the process table read in-process", () => {
  it("answers for one process what ps answers", async () => {
    const ps = (columns: string) => execFileSync("ps", ["-o", columns, "-p", String(child.pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).trim();
    for (const columns of ["comm=", "tty=", "ppid="] as const) expect((await psOne(columns, child.pid!, refuse)).stdout).toBe(ps(columns));
    expect(Date.parse((await psOne("lstart=", child.pid!, refuse)).stdout)).toBe(Date.parse(`${ps("lstart=")} UTC`));
    const at = Date.UTC(2030, 0, 1);
    const [etime, ...command] = (await psOne("etime=,command=", child.pid!, refuse, () => at)).stdout.split(" ");
    expect(command.join(" ")).toBe("/bin/sleep 600");
    expect(etime).toMatch(/^\d+-\d\d:\d\d:\d\d$/);
  });

  it("fails for a pid nothing runs under, as ps exits 1", async () => {
    // Reaped when this returns. A wait for `close` once never ended on a runner, and bun then killed the program every test here reads.
    const { pid } = spawnSync("/usr/bin/true");
    expect(darwinProcess(pid)).toBeNull();
    await expect(psOne("comm=", pid, refuse)).rejects.toThrow("no process");
  });

  // Under `script` a program has a terminal, as an agent has.
  const onTerminal = async (...argv: string[]) => {
    const script = spawn("/usr/bin/script", ["-q", "/dev/null", ...argv], { stdio: "ignore" }); // with a pipe for its input the program never appeared
    let pid = 0;
    const started = () => (pid = darwinProcesses()!.find((p) => p.ppid === script.pid && p.tty !== "??" && p.comm !== "script")?.pid ?? 0) !== 0;
    await pollUntil(started, `${argv[0]} on a terminal`, { every: 20 }).catch((err) => { script.kill("SIGKILL"); throw err; });
    return { pid, end: () => { process.kill(pid, "SIGKILL"); script.kill("SIGKILL"); } };
  };

  it("keeps the columns readers of each table rely on", async () => {
    const sleeper = await onTerminal("/bin/sleep", "600");
    try {
      const aux = (await nativePsLines(PS_AUX))!.find((l) => l.split(/\s+/)[1] === String(sleeper.pid))!;
      expect(aux.split(/\s+/)[6]).toBe(execFileSync("ps", ["-o", "tty=", "-p", String(sleeper.pid)], { encoding: "utf8" }).trim());
      expect(aux.split(/\s+/).slice(10).join(" ")).toBe("/bin/sleep 600");
    } finally {
      sleeper.end();
    }
    expect(await nativePsLines(PS_PARENTS)).toContain(`${child.pid} ${process.pid}`);
    expect(await nativePsLines(PS_PARENTS_ARGS)).toContain(`${child.pid} ${process.pid} (sleep)`); // no reader wants its arguments
  });

  it("keeps a multi-line argument on its process's one row, as ps does", async () => {
    const many = await onTerminal("/bin/sh", "-c", "sleep 600; :", "line one\n1 1 tmux has-session\ttab", "--resume", "abc");
    try {
      const rows = (await nativePsLines(PS_AUX))!;
      expect(rows.filter((l) => !/^-?\d+ \d+ /.test(l) || l.includes("\n"))).toEqual([]); // `nobody` is uid -2
      const ps = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(many.pid)], { encoding: "utf8" }).trim();
      expect(ps).toContain("line one\\0121 1 tmux has-session\\011tab --resume abc");
      expect(rows.find((l) => l.split(" ")[1] === String(many.pid))).toEndWith(` ${ps}`);
    } finally {
      many.end();
    }
  });

  it("calls a dead process its parent has not reaped defunct, as ps does", async () => {
    // perl forks a child that exits at once, prints its pid and never waits for it.
    const parent = spawn("/usr/bin/perl", ["-e", "$|=1; my $p = fork; exit 0 unless $p; print qq($p\\n); sleep 600"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise<string>((r) => parent.stdout!.once("data", (d) => r(String(d)))));
      while (!darwinProcess(pid)?.zombie) await Bun.sleep(20);
      expect((await psOne("comm=", pid, refuse)).stdout).toBe("<defunct>");
      expect(await nativePsLines(PS_PARENTS_ARGS)).toContain(`${pid} ${parent.pid} <defunct>`);
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it("knows a plain program from one that may be an agent", () => {
    expect(mayBeAgent(child.pid!)).toBe(false);
    expect(mayBeAgent(process.pid)).toBe(true); // bun, an interpreter agents run under
  });
});

// A Mac at load 600: 2,000 processes, and the kernel takes 15 to 100ms to hand
// over the arguments of one. The clock moves only when the kernel is asked.
function loadedMac(opts: { count?: number; onTerminals?: number; cost?: (pid: number) => number } = {}) {
  const { count = 2_000, onTerminals = count, cost = (pid) => 15 + (pid % 86) } = opts;
  let clock = 10_000_000, turnAt = clock, longestTurn = 0, reads: number[] = [];
  const argv = new Map<number, string[] | undefined>();
  const procs = new Map<number, DarwinProcess>();
  const start = (pid: number, comm: string, args: string[] | undefined, over: Partial<DarwinProcess> = {}) => {
    argv.set(pid, args);
    procs.set(pid, { pid, ppid: 1, uid: 501, tty: "ttys001", startedAtMs: clock, comm, zombie: false, ...over });
  };
  for (let i = 0; i < count; i++) start(1_000 + i, "node", ["node", `agent-${i}`], { startedAtMs: 0, tty: i < onTerminals ? "ttys001" : "??" });
  const now = () => clock;
  const args = createExecArgs((pid) => { reads.push(pid); clock += cost(pid); const a = argv.get(pid); return a && { args: a }; }, now, 501);
  const onYield: Array<() => void> = [];
  const kernel = {
    processes: () => { clock += 2; return [...procs.values()].map((p) => ({ ...p })); },
    args, now,
    yieldTurn: async () => { longestTurn = Math.max(longestTurn, clock - turnAt); onYield.shift()?.(); turnAt = clock; },
  };
  return {
    kernel, start, procs, argv, args, onYield, now,
    wait: (ms: number) => { clock += ms; turnAt = clock; },
    longestTurn: () => longestTurn,
    readsSince: () => { const r = reads; reads = []; return r; },
    row: async (pid: number, table = PS_AUX) => (await nativePsLines(table, kernel))!.find((l) => l.split(" ")[table === PS_AUX ? 1 : 0] === String(pid)),
  };
}

describe("a Mac slow to hand over arguments", () => {
  it("never holds the loop past one slow read, and asks for each process's arguments once", async () => {
    const mac = loadedMac();
    const snapshot = createPsSnapshots({ env: {}, log: () => {}, now: mac.now, native: (a) => nativePsLines(a, mac.kernel) });
    const first = await snapshot(PS_AUX);
    expect(first).toHaveLength(2_000);
    expect(first[7]).toEndWith(" node agent-7");
    expect(mac.readsSince()).toHaveLength(2_000);
    expect(mac.longestTurn()).toBeLessThanOrEqual(8 + 100);
    for (let at = 0; at < 60_000; at += 1_000) { await snapshot(PS_AUX); await snapshot(PS_PARENTS_ARGS, { aged: true }); mac.wait(1_000); }
    expect(mac.readsSince()).toEqual([]);
    expect(mac.args.size()).toBe(2_000);
  });

  it("shows a new session within the 3s every caller had before, at a small share of the time", async () => {
    const mac = loadedMac();
    const snapshot = createPsSnapshots({ env: {}, log: () => {}, now: mac.now, native: (a) => nativePsLines(a, mac.kernel) });
    await snapshot(PS_AUX);
    // A minute in which a session starts every 5s and a lookup runs every 100ms.
    const from = mac.now(), waiting = new Map<number, number>(), seenAfter: number[] = [];
    let waited = 0;
    for (let next = 0, pid = 9_000; mac.now() - from < 60_000;) {
      if (mac.now() - from >= next) {
        next += 5_000;
        mac.start(++pid, "codex", ["codex", `session-${pid}`]);
        waiting.set(pid, mac.now());
      }
      const rows = await snapshot(PS_AUX);
      for (const [id, at] of waiting) if (rows.some((l) => l.endsWith(` session-${id}`))) { seenAfter.push(mac.now() - at); waiting.delete(id); }
      mac.wait(100);
      waited += 100;
    }
    expect(seenAfter).toHaveLength(12);
    expect(Math.max(...seenAfter)).toBeLessThan(4_000); // the age, and the read that follows it
    expect(mac.longestTurn()).toBeLessThanOrEqual(8 + 100);
    const share = (mac.now() - from - waited) / (mac.now() - from);
    expect(share).toBeLessThan(0.15);
    if (process.env.SHOW) console.log({ share, longest: mac.longestTurn(), slowest: Math.max(...seenAfter) });
  });

  it("asks only for the rows a reader looks at, and never for another user's", async () => {
    const mac = loadedMac({ onTerminals: 300 });
    mac.start(9_001, "login", ["login"], { startedAtMs: 0, uid: 0 });
    mac.start(9_002, "tmux", ["/opt/bin/tmux", "has-session"], { startedAtMs: 0, tty: "??" });
    await nativePsLines(PS_AUX, mac.kernel);
    expect(mac.readsSince()).toHaveLength(300);
    expect(await mac.row(9_001)).toEndWith(" (login)");
    expect(await mac.row(9_002, PS_PARENTS_ARGS)).toBe("9002 1 /opt/bin/tmux has-session");
    expect(mac.readsSince()).toEqual([9_002]);
  });

  it("sees a program started under the same pid, and a pid the system gave out again", async () => {
    const mac = loadedMac({ count: 1 });
    mac.start(5_000, "node", ["node", "launcher"]);
    mac.wait(2_000);
    expect(await mac.row(5_000)).toEndWith(" node launcher");
    mac.wait(8_000);
    mac.argv.set(5_000, ["node", "claude"]); // the launcher becomes the agent, under one name
    mac.wait(YOUNG_PROCESS_MS);
    expect(await mac.row(5_000)).toEndWith(" node claude"); // nobody asked in between
    mac.readsSince();
    await mac.row(5_000);
    expect(mac.readsSince()).toEqual([]);
    mac.argv.set(5_000, ["codex", "resume"]); // an old shell runs exec
    mac.procs.get(5_000)!.comm = "codex";
    expect(await mac.row(5_000)).toEndWith(" codex resume");
    mac.start(5_000, "codex", ["codex", "another"], { startedAtMs: mac.now() - YOUNG_PROCESS_MS });
    expect(await mac.row(5_000)).toEndWith(" codex another");
    mac.procs.delete(5_000);
    await mac.row(5_000);
    expect(mac.args.size()).toBe(1);
  });

  it("does not keep a read that failed", async () => {
    const mac = loadedMac({ count: 0 });
    mac.start(5_000, "claude", undefined, { startedAtMs: 0 });
    expect(await mac.row(5_000)).toEndWith(" (claude)");
    mac.argv.set(5_000, ["claude", "--resume", "abc"]);
    expect(await mac.row(5_000)).toEndWith(" claude --resume abc");
  });

  it("holds what started and leaves out what ended while the first read ran", async () => {
    const mac = loadedMac();
    mac.onYield.push(() => mac.start(9_000, "claude", ["claude", "--resume", "new"]), () => mac.procs.delete(1_500));
    const rows = (await nativePsLines(PS_AUX, mac.kernel))!;
    expect(rows.some((l) => l.endsWith(" claude --resume new"))).toBe(true);
    expect(rows.some((l) => l.split(" ")[1] === "1500")).toBe(false);
  });

  it("rests longer after a slow read for a sweep, and never for a caller that acts on what is missing", async () => {
    expect([10, 2_000, 60_000].map((took) => [psTableMaxAge(took, true), psTableMaxAge(took, false)])).toEqual([[3_000, 3_000], [20_000, 3_000], [60_000, 3_000]]);
    let clock = 0, reads = 0;
    const snapshot = createPsSnapshots({ env: {}, log: () => {}, now: () => clock, native: async () => { reads++; clock += 2_000; return ["1 1"]; } });
    await snapshot(PS_PARENTS);
    clock += 4_000;
    await snapshot(PS_PARENTS, { aged: true });
    expect(reads).toBe(1);
    await snapshot(PS_PARENTS);
    expect(reads).toBe(2);
  });
});

it("runs ps where the table cannot be read, and shares one read among callers", async () => {
  let reads = 0;
  const snapshot = createPsSnapshots({ env: process.env, log: () => {}, native: async () => { reads++; return undefined; } });
  const [a, b] = await Promise.all([snapshot(PS_PARENTS), snapshot(PS_PARENTS)]);
  expect(reads).toBe(1);
  expect(a).toBe(b);
  expect(a.some((l) => l.trim().split(/\s+/)[0] === String(process.pid))).toBe(true);
}, 30_000);

// A child of the daemon waits its turn behind the daemon's git scans: at load
// 300 each ps or lsof took 5 to 29s, and a new session waited on eight of them.
it.if(process.platform === "darwin")("finds a Claude session's spawner without running ps or lsof", async () => {
  const ran = join(dir, "ran");
  for (const name of ["ps", "lsof"]) {
    writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} "$@" >> ${ran}\nexit 1\n`);
    chmodSync(join(dir, name), 0o755);
  }
  // Started by nobody still alive, so no agent running this test is above it.
  const pid = Number(execFileSync("/bin/sh", ["-c", "sleep 600 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).trim());
  const transcript = join(dir, "5b0c6a5e-0000-4000-8000-000000000001.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString() })}\n`);
  const script = `
    import { mkdirSync, writeFileSync } from "node:fs";
    const home = ${JSON.stringify(dir)};
    mkdirSync(home + "/.codecast/session-registry", { recursive: true });
    writeFileSync(home + "/.codecast/session-registry/5b0c6a5e-0000-4000-8000-000000000001.json", JSON.stringify({ pid: ${pid}, tty: "ttys001", ts: Math.floor(Date.now() / 1000) + 5 }));
    const { resolveSpawnerConversation } = await import(${JSON.stringify(join(import.meta.dir, "daemon.ts"))});
    const none = { hasEntries: () => false, parentForPanes: () => null };
    const found = await resolveSpawnerConversation(${JSON.stringify(transcript)}, "5b0c6a5e-0000-4000-8000-000000000001", "claude", {}, none);
    console.log("RESULT", found);
    process.exit(0);`;
  writeFileSync(join(dir, "probe.ts"), script);
  let out: string;
  try {
    out = execFileSync(process.execPath, [join(dir, "probe.ts")], { encoding: "utf8", env: { ...process.env, HOME: dir, CODECAST_DIR: join(dir, ".codecast"), PATH: `${dir}:${process.env.PATH}` } });
  } finally {
    process.kill(pid, "SIGKILL");
  }
  expect(out).toContain("RESULT null");
  expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("");
}, 120_000);
