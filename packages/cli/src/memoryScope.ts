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
export const serviceDir = "/sys/fs/cgroup/system.slice/codecast-daemon.service";
const uid = process.getuid?.();
const base = "/sys/fs/cgroup/user.slice/user-" + uid + ".slice/user@" + uid + ".service/";
export const sliceDir = base + slice;
export const osReserve = (ram: number) => Math.max(3 * GiB, ram * .10);

export function anonymousBytes(dir: string) {
  return Number(/^anon (\d+)/m.exec(readKernelFile(dir + "/memory.stat"))?.[1] ?? 0);
}
type Kind = "agent" | "ci" | "shared";
type Settings = { enabled?: boolean; agentGiB?: number; ciGiB?: number; totalGiB?: number };
export type Limits = { slice: string; total: number; limit: number };
type Report = (message: string) => void;
const warn = (message: string) => console.warn("[memory]", message);

export function readKernelFile(file: string): string {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
}

// Leave at least half the machine outside the slice. At first use also
// account for the daemon's existing anonymous memory (including old sessions
// and watchers), one more build, and 10% for the OS. File cache is reclaimable.
export function memoryLimits(kind: Kind, ram: number, anon: number, config: Settings = {}): Limits {
  const gib = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value * GiB : fallback;
  const reserve = osReserve(ram) + Math.min(8 * GiB, ram / 4);
  const total = Math.floor(Math.max(Math.min(GiB, ram / 8), Math.min(
    gib(config.totalGiB, ram / 2), ram - reserve - anon,
  )));
  const wanted = kind === "ci" ? gib(config.ciGiB, Math.min(32 * GiB, ram * .40, total * .9))
    : gib(config.agentGiB, Math.min(16 * GiB, ram * .45));
  return { slice, total, limit: Math.floor(Math.min(total, wanted)) };
}

export function configuredLimits(kind: Kind): Limits | undefined {
  if (process.platform !== "linux") return;
  if (kind === "shared" && !/\/cast-(agent|ci)-[a-f0-9-]+\.scope$/.test(readKernelFile("/proc/self/cgroup"))) return;
  const raw = readKernelFile(path.join(defaultConfigDir(), "memory-limits.json"));
  let config: Settings = {};
  if (raw) {
    try { config = JSON.parse(raw) ?? {}; } catch { warn("Invalid memory-limits.json, leaving memory limits off"); }
  }
  if (kind !== "shared" && (config.enabled !== true || process.env.CAST_MEMORY_LIMITS === "off")) return;
  const active = Number(readKernelFile(sliceDir + "/memory.max"));
  const limits = memoryLimits(kind, os.totalmem(), anonymousBytes(serviceDir), config);
  if (!active) return limits;
  // Size individual jobs against the running slice, even if old jobs have
  // since exited or more watchers have started.
  return memoryLimits(kind, os.totalmem(), 0, { ...config, totalGiB: active / GiB });
}

// The file slot counts running CI jobs, including ones that have yet to
// allocate. Reserve their full budget and count actual agent use only once.
export function ciPlaces(limits = configuredLimits("ci"), dir = sliceDir) {
  if (!limits || !fs.existsSync("/run/user/" + uid + "/bus")) return Infinity;
  const total = Number(readKernelFile(dir + "/memory.max")) || limits.total;
  let used = anonymousBytes(dir);
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith("cast-ci-")) used -= anonymousBytes(dir + "/" + name);
    }
  } catch { /* The first job creates the slice. */ }
  return Math.max(0, Math.floor((total - Math.max(0, used)) / Math.min(total, limits.limit)));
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
  let lastPid: number | undefined;
  let last: string | undefined;
  let pending = Promise.resolve();
  let watcher: fs.FSWatcher | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let finished: Promise<string | undefined> | undefined;
  async function identify(confirmed: boolean, parentOom = false) {
    // The kernel counters and SIGKILL can reach us before journald writes.
    let victim: ReturnType<typeof killedProcess>;
    for (const delay of confirmed ? [200, 500, 1000] : [200]) {
      await new Promise(resolve => setTimeout(resolve, delay));
      const lines = await run("journalctl", ["-k", "--no-pager", "-o", "cat", "--since", "-30s",
        "--grep", "task_memcg=.*/" + unit]).catch(() => "");
      victim = killedProcess(lines, unit);
      if (victim && victim.pid !== lastPid) break;
      victim = undefined;
    }
    if (!confirmed && !victim) return;
    if (victim) lastPid = victim.pid;
    const who = victim ? victim.name + " (pid " + victim.pid + ")" : "a process";
    const cap = (victim?.aggregate ?? parentOom) ? "shared limit of " + describe(limits.total) : "limit of " + describe(limits.limit);
    last = "Linux killed " + who + " for memory. This workload has a " + cap + ".";
    report(last);
  }
  function inspect() {
    const counters = readKernelFile(events);
    const count = Number(/^oom_kill (\d+)/m.exec(counters)?.[1] ?? 0);
    if (count > seen) {
      seen = count;
      const parentOom = /^oom 0$/m.test(counters) && /^oom [1-9]/m.test(readKernelFile(path.join(dir, "..", "memory.events")));
      pending = pending.then(() => identify(true, parentOom));
    }
    if (!counters && !fs.existsSync(events)) void finish();
  }
  async function close() {
    watcher?.close();
    clearInterval(poll);
    await pending;
    // The last process can disappear together with its cgroup before the
    // event is readable. A continue scope can even have a successful Result.
    // Result can still describe the earlier kill. Only a different victim
    // in the journal establishes another kill after one was reported.
    const result = !last && await run("systemctl", ["--user", "show", "-p", "Result", "--value", unit]).catch(() => "");
    await identify(result === "oom-kill");
    if (last) await run("systemctl", ["--user", "reset-failed", unit]).catch(() => {});
    return last;
  }
  function finish() {
    return finished ??= close();
  }
  function fallback() {
    watcher?.close();
    if (!poll && !finished) {
      poll = setInterval(inspect, 1000);
      poll.unref();
    }
  }
  try {
    watcher = fs.watch(events, { persistent: false }, inspect);
    watcher.on("error", fallback);
  } catch { fallback(); } // inotify instances can be exhausted by builds
  inspect();
  return () => { inspect(); return finish(); };
}

// StartTransientUnit returns a job. Check again after the final sleep so
// a late attachment still gets an observer before the command can fork.
export async function waitForScope(attached: () => boolean, sleep = (ms: number) =>
  new Promise<void>(resolve => setTimeout(resolve, ms))) {
  let remaining = 5000;
  for (let delay = 10; remaining > 0; delay = Math.min(delay * 2, 250)) {
    if (attached()) return true;
    const wait = Math.min(delay, remaining);
    await sleep(wait);
    remaining -= wait;
  }
  return attached();
}

export async function placeNewProcess(pid: number, kind: Kind, report: Report, limits = configuredLimits(kind)) {
  if (!limits) return;
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("missing child pid");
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
      const total = Number(readKernelFile(parent + "/memory.max"));
      if (!(total > 0)) throw new Error("no memory controller on the user slice");
      limits = { ...limits, total, limit: Math.min(total, limits.limit) };
      props.push(["Slice", "s", limits.slice], ["MemoryMax", "t", String(limits.limit)],
        ["MemorySwapMax", "t", "0"], ["OOMPolicy", "s", kind === "ci" ? "kill" : "continue"]);
    }
    const attached = () => readKernelFile("/proc/" + pid + "/cgroup").endsWith("/" + unit);
    try {
      await transient(unit, props);
    } catch (error) {
      // A timed-out bus client can leave a job running in the manager.
      if (!(error as { killed?: boolean }).killed && !attached()) throw error;
    }
    const dir = parent + "/" + unit;
    if (!await waitForScope(attached)) {
      // Verify from the manager's side too if /proc was stale or unreadable.
      const group = await run("systemctl", ["--user", "show", "-p", "ControlGroup", "--value", unit]).catch(() => "");
      if (!attached() && !(group && readKernelFile("/sys/fs/cgroup" + group + "/cgroup.procs").split("\n").includes(String(pid)))) {
        throw new Error("scope did not attach");
      }
    }
    if (kind !== "shared") return observe(dir, unit, limits, report);
  } catch (error) {
    warn("Starting " + kind + " without isolation. " + String(error).trim().split("\n").at(-1));
  }
}

export async function scopePane(target: string, tmux: (args: string[]) => string | Promise<string>, report: Report, limits = configuredLimits("agent")) {
  if (!limits) return;
  try {
    const pid = await tmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
    await placeNewProcess(Number(pid), "agent", report, limits);
  } catch (error) { warn("Starting pane without isolation. " + String(error)); }
}

// Hold only the new child on a private fd until its scope is ready. exec
// preserves its pid and process group. EOF also releases it if the caller dies.
export function spawnScoped(kind: Kind, command: string, args: string[], options: SpawnOptions, report: Report = warn, limits = configuredLimits(kind)): ChildProcess & { memoryResult?: Promise<string | undefined> } {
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
