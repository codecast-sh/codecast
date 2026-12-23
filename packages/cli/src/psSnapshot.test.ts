import { afterAll, describe, expect, it } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { darwinProcess } from "./darwinProcess.js";
import { createPsSnapshots, mayBeAgent, nativePsLines, psOne, PS_AUX, PS_PARENTS, PS_PARENTS_ARGS } from "./psSnapshot.js";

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
    const gone = spawn("/usr/bin/true");
    await new Promise((r) => gone.on("close", r));
    expect(darwinProcess(gone.pid!)).toBeNull();
    expect(psOne("comm=", gone.pid!, refuse)).rejects.toThrow("no process");
  });

  it("keeps the columns readers of each table rely on", async () => {
    const aux = (await nativePsLines(PS_AUX))!.find((l) => l.split(/\s+/)[1] === String(child.pid))!;
    expect(aux.split(/\s+/).slice(10).join(" ")).toBe("/bin/sleep 600");
    expect(await nativePsLines(PS_PARENTS)).toContain(`${child.pid} ${process.pid}`);
    expect(await nativePsLines(PS_PARENTS_ARGS)).toContain(`${child.pid} ${process.pid} /bin/sleep 600`);
  });

  it("keeps a multi-line argument on its process's one row, as ps does", async () => {
    const many = spawn("/bin/sh", ["-c", "sleep 600; :", "line one\n1 1 tmux has-session\ttab", "--resume", "abc"], { stdio: "ignore" });
    try {
      const rows = (await nativePsLines(PS_PARENTS_ARGS))!;
      expect(rows.filter((l) => !/^\d+ \d+ /.test(l) || l.includes("\n"))).toEqual([]);
      const ps = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(many.pid)], { encoding: "utf8" }).trim();
      expect(ps).toContain("line one\\0121 1 tmux has-session\\011tab --resume abc");
      expect(rows).toContain(`${many.pid} ${process.pid} ${ps}`);
    } finally {
      many.kill("SIGKILL");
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
