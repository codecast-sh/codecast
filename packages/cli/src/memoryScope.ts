// Only new processes enter these scopes. A pane shell is placed before its
// first command, so the shell, tty, environment and process group stay intact.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { defaultConfigDir } from "./config/configDir.js";
import { execFileAsync, spawn, type ChildProcess, type SpawnOptions } from "./proc.js";

const GiB = 1024 ** 3;
const slice = "codecastwork.slice";
type Kind = "agent" | "ci" | "shared";
type Settings = { enabled?: boolean; agentGiB?: number; ciGiB?: number; totalGiB?: number };
export type Limits = { slice: string; total: number; limit: number };
type Report = (message: string) => void;
const warn = (message: string) => console.warn("[memory]", message);

function read(file: string): string {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
}

// Leave at least half the machine outside the slice. At first use also
// account for the daemon's existing anonymous memory (including old sessions
// and watchers), one more build, and 10% for the OS. File cache is reclaimable.
export function memoryLimits(kind: Kind, ram: number, anon: number, config: Settings = {}): Limits {
  const gib = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value * GiB : fallback;
  const reserve = Math.max(3 * GiB, ram * .10) + Math.min(8 * GiB, ram / 4);
  const total = Math.floor(Math.max(Math.min(GiB, ram / 8), Math.min(
    gib(config.totalGiB, ram / 2), ram - reserve - anon,
  )));
  const wanted = kind === "ci" ? gib(config.ciGiB, Math.min(32 * GiB, ram * .45))
    : gib(config.agentGiB, Math.min(16 * GiB, ram * .45));
  return { slice, total, limit: Math.floor(Math.min(total, wanted)) };
}

function settings(kind: Kind): Limits | undefined {
  if (process.platform !== "linux") return;
  const here = read("/proc/self/cgroup");
  if (kind === "shared" && !(/\/cast-(agent|ci)-[a-f0-9-]+\.scope$/.test(here))) return;
  const raw = read(path.join(defaultConfigDir(), "memory-limits.json"));
  let config: Settings = {};
  if (raw) {
    try { config = JSON.parse(raw) ?? {}; } catch { warn("Invalid memory-limits.json, using defaults"); }
  }
  if (kind !== "shared" && (config.enabled === false || process.env.CAST_MEMORY_LIMITS === "off")) return;
  const stat = read("/sys/fs/cgroup/system.slice/codecast-daemon.service/memory.stat");
  return memoryLimits(kind, os.totalmem(), Number(/^anon (\d+)/m.exec(stat)?.[1] ?? 0), config);
}

function manager() {
  const runtime = "/run/user/" + process.getuid!();
  return { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: "unix:path=" + runtime + "/bus" };
}

async function run(file: string, args: string[]) {
  return (await execFileAsync(file, args, { env: manager(), timeout: 2500, encoding: "utf8" })).stdout.trim();
}

// systemd-run --scope uses this same call. Registering the PID directly
// lets a failed request fall through without ever running the command twice.
async function transient(unit: string, properties: string[][]) {
  await run("busctl", ["--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
    "org.freedesktop.systemd1.Manager", "StartTransientUnit", "ssa(sv)a(sa(sv))",
    unit, "fail", String(properties.length), ...properties.flat(), "0"]);
}

const describe = (bytes: number) => (bytes / GiB).toFixed(2) + " GiB";
export function killedProcess(lines: string, unit: string) {
  for (const line of lines.split("\n").reverse()) {
    const match = /oom_memcg=([^,]+),task_memcg=([^,]+),task=(.*),pid=(\d+),uid=/.exec(line);
    if (match && match[2]!.endsWith("/" + unit)) {
      return { name: match[3]!.replace(/[^\w. +_-]/g, "?"), pid: Number(match[4]), aggregate: !match[1]!.endsWith("/" + unit) };
    }
  }
}

// OOMPolicy=continue leaves the agent running when a child dies. The
// scope's Result alone cannot tell us that. The kernel names the victim in
// the journal, and the scope path there distinguishes concurrent kills.
function observe(dir: string, unit: string, limits: Limits, report: Report) {
  const events = path.join(dir, "memory.events");
  let seen = 0;
  let last = "";
  let pending = Promise.resolve();
  const inspect = () => {
    const count = Number(/^oom_kill (\d+)/m.exec(read(events))?.[1] ?? 0);
    if (count <= seen) return;
    seen = count;
    pending = pending.then(async () => {
      const lines = await run("journalctl", ["-k", "--no-pager", "-o", "cat", "-n", "50", "--grep", "task_memcg=.*/" + unit]).catch(() => "");
      const victim = killedProcess(lines, unit);
      const who = victim ? victim.name + " (pid " + victim.pid + ")" : "a process";
      const cap = victim?.aggregate ? "shared limit of " + describe(limits.total) : "limit of " + describe(limits.limit);
      last = "Linux killed " + who + " for memory. This workload has a " + cap + ".";
      report(last);
    });
  };
  const watcher = fs.watch(events, { persistent: false }, () => {
    inspect();
    if (!fs.existsSync(events)) watcher.close();
  });
  watcher.on("error", () => watcher.close());
  inspect();
  return async () => {
    inspect();
    watcher.close();
    await pending;
    if (!last && await run("systemctl", ["--user", "show", "-p", "Result", "--value", unit]).catch(() => "") === "oom-kill") {
      last = "Linux stopped this workload for memory (limit " + describe(limits.limit) + ").";
      report(last);
    }
    if (last) await run("systemctl", ["--user", "reset-failed", unit]).catch(() => {});
    return last;
  };
}

export async function placeNewProcess(pid: number, kind: Kind, report: Report, limits = settings(kind)) {
  if (!limits) return;
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("missing child pid");
    const uid = process.getuid!();
    const base = "/sys/fs/cgroup/user.slice/user-" + uid + ".slice/user@" + uid + ".service/";
    const parent = base + limits.slice;
    const unit = "cast-" + kind + "-" + randomUUID() + ".scope";
    const props = [["PIDs", "au", "1", String(pid)]];
    if (kind !== "shared") {
      if (!fs.existsSync(parent)) {
        try {
          await transient(limits.slice, [["MemoryMax", "t", String(limits.total)], ["MemorySwapMax", "t", "0"]]);
        } catch (e) { if (!fs.existsSync(parent)) throw e; }
      }
      // Read back the existing slice. Never lower its limit under live jobs.
      const total = Number(read(parent + "/memory.max"));
      if (!(total > 0)) throw new Error("no memory controller on the user slice");
      limits = { ...limits, total, limit: Math.min(total, limits.limit) };
      props.push(["Slice", "s", limits.slice], ["MemoryMax", "t", String(limits.limit)],
        ["MemorySwapMax", "t", "0"], ["OOMPolicy", "s", kind === "ci" ? "kill" : "continue"]);
    }
    await transient(unit, props);
    // StartTransientUnit returns a job. Wait for the manager to attach this
    // PID before allowing it to fork, even when this machine is busy.
    for (let n = 0; n < 40; n++) {
      if (read("/proc/" + pid + "/cgroup").endsWith("/" + unit)) {
        if (kind !== "shared") return observe(parent + "/" + unit, unit, limits, report);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("scope did not attach");
  } catch (error) {
    warn("Starting " + kind + " without isolation. " + String(error).trim().split("\n").at(-1));
  }
}

export async function scopePane(target: string, tmux: (args: string[]) => string | Promise<string>, report: Report, limits = settings("agent")) {
  if (!limits) return;
  try {
    const pid = await tmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
    await placeNewProcess(Number(pid), "agent", report, limits);
  } catch (error) { warn("Starting pane without isolation. " + String(error)); }
}

// Hold only the new child on a private fd until its scope is ready. exec
// preserves its pid and process group. EOF also releases it if the caller dies.
export function spawnScoped(kind: Kind, command: string, args: string[], options: SpawnOptions, report: Report = warn, limits = settings(kind)): ChildProcess & { memoryResult?: Promise<string | undefined> } {
  if (!limits || !Array.isArray(options.stdio)) return spawn(command, args, options);
  const child = spawn("/bin/sh", ["-c", 'read -r ready <&3; exec 3<&-; exec "$@"', "cast", command, ...args],
    { ...options, stdio: [...options.stdio, "pipe"] });
  if (child.pid) {
    const gate = child.stdio[3];
    gate?.on("error", () => {});
    const ready = placeNewProcess(child.pid, kind, report, limits);
    void ready.finally(() => gate?.destroy());
    const memoryResult = new Promise<string | undefined>((resolve) => {
      child.once("exit", () => {
        void ready.then((finish) => finish?.()).then(resolve, () => resolve(undefined));
      });
    });
    return Object.assign(child, { memoryResult });
  }
  return child;
}
