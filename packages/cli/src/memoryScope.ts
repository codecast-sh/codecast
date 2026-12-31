// Only new processes enter these scopes. A pane shell is placed before its
// first command, so the shell, tty, environment and process group stay intact.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { osUserName } from "./agentEnv.js";
import { defaultConfigDir } from "./config/configDir.js";
import { execFileAsync, spawn, type ChildProcess, type SpawnOptions } from "./proc.js";
import { agentBinaryFromPsRow } from "./sessionProcessMatcher.js";
import type { SyncService } from "./syncService.js";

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
/** `agentAlive` is false once no agent process is left in the scope. */
export type MemoryReport = (message: string, agentAlive: boolean) => void;
const warn = (message: string) => console.warn("[memory]", message);
// Admission asks again every second or so while a Local CI run waits.
let lastWarning = "";
function warnOnce(message: string) {
  if (message !== lastWarning) warn(message);
  lastWarning = message;
}

export function readKernelFile(file: string): string {
  try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; }
}

/** One process of a cgroup: its parent, its arguments and the agent client it is, or null when it cannot be read. */
export function readProcess(pid: number, proc = "/proc") {
  const stat = readKernelFile(proc + "/" + pid + "/stat");
  if (!stat) return null;
  const end = stat.lastIndexOf(")");
  const args = readKernelFile(proc + "/" + pid + "/cmdline").split("\0");
  return { parent: Number(stat.slice(end + 2).split(" ")[1]), args,
    client: agentBinaryFromPsRow(stat.slice(stat.indexOf("(") + 1, end), args.slice(0, 2).join(" ")) };
}

const agentIn = (dir: string) => readKernelFile(dir + "/cgroup.procs").split("\n")
  .some(pid => pid && readProcess(Number(pid))?.client);

// The largest agent tree measured was 1.4 GiB and the one Local CI run 2.0
// GiB, so no single job gets less than 2, and the shared slice only opens
// with room for a Local CI run beside an agent (scaled down on small hosts).
const jobFloor = 2 * GiB;
const sliceFloor = (ram: number) => Math.max(jobFloor, Math.min(6 * GiB, ram / 4));

// Leave at least half the machine outside the slice. Also leave what the
// daemon service and the shared watchers hold now, one more build, and 10% for
// the OS. File cache is reclaimable. `outside` shrinks as old sessions exit, so
// the total grows with it, and it never drops below the running slice's
// `active`. Undefined when there is no room for a slice that jobs can work in.
export function memoryLimits(kind: Kind, ram: number, outside: number, config: Settings = {}, active = 0, refuse: (message: string) => void = () => {}): Limits | undefined {
  const pinned = (key: "agentGiB" | "ciGiB" | "totalGiB", most = Infinity) => {
    const value = config[key];
    if (value === undefined) return;
    if (typeof value === "number" && value * GiB >= jobFloor && value * GiB <= most) return value * GiB;
    refuse("Ignoring " + key + " " + JSON.stringify(value) + " in memory-limits.json. It must be a number of at least " +
      jobFloor / GiB + (Number.isFinite(most) ? " and at most " + (Math.floor(most / GiB * 10) / 10) + " on this host" : "") + ".");
  };
  const pin = pinned("totalGiB", ram - osReserve(ram));
  const room = Math.min(ram / 2, ram - osReserve(ram) - Math.min(8 * GiB, ram / 4) - outside);
  const total = Math.floor(Math.max(active, pin ?? (room >= sliceFloor(ram) ? room : 0)));
  if (!total) return;
  const wanted = kind === "ci" ? pinned("ciGiB") ?? Math.min(32 * GiB, Math.max(4 * GiB, total / 3))
    : pinned("agentGiB") ?? Math.min(16 * GiB, ram * .45);
  return { slice, total, limit: Math.floor(Math.min(total, wanted)) };
}

// The service and the slice are cgroups of their own. Shared watchers, dev
// servers and browsers that jobs start run beside the slice in the user manager.
const outsideBytes = () => anonymousBytes(serviceDir) + Math.max(0, anonymousBytes(base) - anonymousBytes(sliceDir));

function settings(refuse: (message: string) => void = () => {}): Settings {
  const raw = readKernelFile(path.join(defaultConfigDir(), "memory-limits.json"));
  if (!raw) return {};
  try { return JSON.parse(raw) ?? {}; } catch { refuse("Invalid memory-limits.json, leaving memory limits off"); }
  return {};
}

export function configuredLimits(kind: Kind): Limits | undefined {
  if (process.platform !== "linux") return;
  // A shared process only leaves its caller's scope. It has no limit of its own.
  if (kind === "shared") return /\/cast-(agent|ci|ship)-[a-f0-9-]+\.scope$/.test(readKernelFile("/proc/self/cgroup")) ? { slice, total: 0, limit: 0 } : undefined;
  let refused = "";
  const refuse = (message: string) => { refused ||= message; };
  const config = settings(refuse);
  const enabled = config.enabled === true && process.env.CAST_MEMORY_LIMITS !== "off";
  const limits = enabled ? memoryLimits(kind, os.totalmem(), outsideBytes(), config, Number(readKernelFile(sliceDir + "/memory.max")) || 0, refuse) : undefined;
  if (enabled && !limits) refuse("The daemon service and its watchers leave too little memory for a shared slice. New agents and Local CI start without memory limits until some of it is free.");
  if (refused) warnOnce(refused); else lastWarning = "";
  return limits;
}

/** The most the slice can reach once everything outside it has drained. */
export const fullSlice = (ram: number, active: number) => memoryLimits("agent", ram, 0, settings(), active)?.total ?? active;

/** Why scopes cannot be used here. Without linger systemd stops the user manager, and every scope in it, at the last logout. */
export function managerProblem(lingerDir = "/var/lib/systemd/linger"): string | undefined {
  if (!fs.existsSync("/run/user/" + uid + "/bus")) return "This user has no systemd manager.";
  const user = osUserName();
  if (!fs.existsSync(path.join(lingerDir, user))) return "Linger is off for " + user + ", so systemd would end the agents at logout. Turn it on with: loginctl enable-linger " + user;
}

// The file slot counts running CI jobs, including ones that have yet to
// allocate. Reserve their full budget and count actual agent use only once.
export function ciPlaces(limits = configuredLimits("ci"), dir = sliceDir) {
  if (!limits || managerProblem()) return Infinity;
  // The launch raises a slice that has room to grow (placeNewProcess).
  const total = Math.max(limits.total, Number(readKernelFile(dir + "/memory.max")) || 0);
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
function observe(dir: string, unit: string, limits: Limits, report: MemoryReport) {
  const events = path.join(dir, "memory.events");
  let seen = 0;
  let lastPid: number | undefined;
  let last: string | undefined;
  let pending = Promise.resolve();
  const watchers: fs.FSWatcher[] = [];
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
    report(last, agentIn(dir));
  }
  function inspect() {
    const counters = readKernelFile(events);
    const count = Number(/^oom_kill (\d+)/m.exec(counters)?.[1] ?? 0);
    if (count > seen) {
      seen = count;
      const parentOom = /^oom 0$/m.test(counters) && /^oom [1-9]/m.test(readKernelFile(path.join(dir, "..", "memory.events")));
      pending = pending.then(() => identify(true, parentOom));
    }
    // The scope empties (a closed pane, an agent that quit) before anyone asks.
    if (/^populated 0$/m.test(readKernelFile(dir + "/cgroup.events")) || !fs.existsSync(events)) void finish();
  }
  async function close() {
    stopWatching();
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
  function stopWatching() {
    for (const watcher of watchers.splice(0)) watcher.close();
  }
  function fallback() {
    stopWatching();
    if (!poll && !finished) {
      poll = setInterval(inspect, 1000);
      poll.unref();
    }
  }
  try {
    for (const file of [events, dir + "/cgroup.events"]) {
      const watcher = fs.watch(file, { persistent: false }, inspect);
      watchers.push(watcher);
      watcher.on("error", fallback);
    }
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

export async function placeNewProcess(pid: number, kind: Kind, report: MemoryReport, limits = configuredLimits(kind)) {
  if (!limits) return;
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("missing child pid");
    const problem = managerProblem();
    if (problem) throw new Error(problem);
    const parent = base + limits.slice;
    const unit = "cast-" + kind + "-" + randomUUID() + ".scope";
    const props = [["PIDs", "au", "1", String(pid)]];
    if (kind !== "shared") {
      if (!fs.existsSync(parent)) {
        try {
          await transient(limits.slice, [["MemoryMax", "t", String(limits.total)], ["MemorySwapMax", "t", "0"]]);
        } catch (e) { if (!fs.existsSync(parent)) throw e; }
      }
      // Raise a slice sized while the host was busier. Never lower it under live jobs.
      const ceiling = () => Number(readKernelFile(parent + "/memory.max"));
      if (ceiling() < limits.total) {
        await run("systemctl", ["--user", "set-property", "--runtime", limits.slice, "MemoryMax=" + limits.total])
          .catch(error => warn("Could not raise the shared limit. " + String(error).trim().split("\n").at(-1)));
      }
      const total = ceiling();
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

const shipSlice = "codecastship.slice";

/** Whether work that ships shares the daemon's group with the sessions: with memory limits on they have a slice of their own. */
export const shipsAmongSessions = (cgroup: string, limitsOn: boolean) => !limitsOn && cgroup.endsWith("/" + path.basename(serviceDir));

/**
 * Moves this process, and what it starts, out of the daemon's group into one of its own, so a release or a landing gets
 * up to half the machine however many tests the sessions run there. On 2026-12-31 publishing a CLI release took 6 to 10
 * minutes on a machine with a load of 80 to 100 on 16 cores. Anything in the way leaves it where it is.
 */
export async function takeShipShare(pid = process.pid): Promise<boolean> {
  if (process.platform !== "linux" || !shipsAmongSessions(readKernelFile("/proc/" + pid + "/cgroup"), settings().enabled === true) || managerProblem()) return false;
  return enterShipShare(pid);
}

export async function enterShipShare(pid: number): Promise<boolean> {
  const unit = "cast-ship-" + randomUUID() + ".scope";
  const attached = () => readKernelFile("/proc/" + pid + "/cgroup").endsWith("/" + unit);
  try {
    if (!fs.existsSync(base + shipSlice)) await transient(shipSlice, [["CPUWeight", "t", "1000"]]).catch((e) => { if (!fs.existsSync(base + shipSlice)) throw e; });
    // As in the daemon's group: a child killed for memory fails its step, and the deploy or the landing lives to say so.
    await transient(unit, [["PIDs", "au", "1", String(pid)], ["Slice", "s", shipSlice], ["OOMPolicy", "s", "continue"]])
      // A timed-out bus client can leave a job running in the manager.
      .catch((error) => { if (!error.killed) throw error; });
    if (!await waitForScope(attached)) throw new Error("scope did not attach");
    return true;
  } catch (error) {
    warn("Shipping with the sessions' share of the CPU. " + String(error).trim().split("\n").at(-1));
    return false;
  }
}

export async function scopePane(target: string, tmux: (args: string[]) => string | Promise<string>, report: MemoryReport, limits = configuredLimits("agent")) {
  if (!limits) return;
  try {
    const pid = await tmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
    await placeNewProcess(Number(pid), "agent", report, limits);
  } catch (error) { warn("Starting pane without isolation. " + String(error)); }
}

export type MemoryKillSync = Pick<SyncService, "setSessionError"> & {
  addMessage(m: { conversationId: string; messageUuid: string; role: "system"; subtype: string; content: string; timestamp: number }): Promise<unknown>;
};

/** A killed child is a line in the conversation of an agent that works on. session_error is for an agent that is gone: the apps show it as failed. */
export async function reportMemoryKill(sync: MemoryKillSync, conversationId: string, message: string, agentAlive: boolean) {
  if (agentAlive) await sync.addMessage({ conversationId, messageUuid: `memory-kill-${randomUUID()}`, role: "system", subtype: "informational", content: message + " The agent is still running.", timestamp: Date.now() });
  else await sync.setSessionError(conversationId, message, { force: true });
}

// Hold only the new child on a private fd until its scope is ready. exec
// preserves its pid and process group. EOF also releases it if the caller dies.
export function spawnScoped(kind: Kind, command: string, args: string[], options: SpawnOptions, report: MemoryReport = warn, limits = configuredLimits(kind)): ChildProcess & { memoryResult?: Promise<string | undefined> } {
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
