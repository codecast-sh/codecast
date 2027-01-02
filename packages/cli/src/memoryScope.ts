// Only new processes enter these scopes. A pane shell is placed before its
// first command, so the shell, tty, environment and process group stay intact.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { osUserName } from "./agentEnv.js";
import { defaultConfigDir } from "./config/configDir.js";
import { formatSessionMessage, memoryNoticeClientId } from "@codecast/shared/contracts";
import { execFileAsync, spawn, type ChildProcess, type SpawnOptions } from "./proc.js";
import { agentBinaryFromPsRow } from "./sessionProcessMatcher.js";
import type { SyncService } from "./syncService.js";

const GiB = 1024 ** 3;
const slice = "codecastwork.slice";
// Sessions with only limits of their own (sessionLimits). It carries no limit, so a codecastwork.slice always means
// the hard limits are on, and what these sessions use counts as outside it.
const sessionSlice = "codecastsessions.slice";
export const serviceDir = "/sys/fs/cgroup/system.slice/codecast-daemon.service";
const uid = process.getuid?.();
const base = "/sys/fs/cgroup/user.slice/user-" + uid + ".slice/user@" + uid + ".service/";
export const sliceDir = base + slice;
export const osReserve = (ram: number) => Math.max(3 * GiB, ram * .10);

export function anonymousBytes(dir: string) {
  return Number(/^anon (\d+)/m.exec(readKernelFile(dir + "/memory.stat"))?.[1] ?? 0);
}
type Kind = "agent" | "ci" | "shared";
type Settings = { enabled?: boolean; agentGiB?: number; ciGiB?: number; totalGiB?: number; agentSoftGiB?: number; agentThreads?: number };
/** How long a session may be held back at its soft limit before Codecast ends a branch of it, and then the next, in ms. */
type Patience = { first: number; again: number };
const patient: Patience = { first: 30_000, again: 10_000 };
/** Bytes, and 0 for a hard limit that is not set: `total` of the slice, `limit` of the scope. `soft` is the scope's MemoryHigh, `tasks` its TasksMax in threads. */
export type Limits = { slice: string; total: number; limit: number; soft?: number; tasks?: number; patience?: Patience };
/**
 * `agentAlive` is false once no agent process is left in the scope, and undefined when that cannot be told. `advice` is
 * set when a program was ended: what the agent needs to know before it starts that program again.
 */
export type MemoryReport = (message: string, agentAlive?: boolean, advice?: string) => void;
export type MemoryNews = Parameters<MemoryReport>;
const meetsItAgain = "The same program will meet the same limit if it is started again unchanged.";
const sharedMeetsItAgain = "The same program can meet that limit again if it is started again unchanged while other sessions use as much.";
// A loop that Linux kills over and over would cost the agent a turn each time.
const sameKillQuiet = 10 * 60_000;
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

/** A process from its /proc stat and cmdline. `born` is its start in clock ticks since boot, which with the pid names it for good. */
export function parseProcess(stat: string, cmdline: string) {
  const end = stat.lastIndexOf(")");
  const name = stat.slice(stat.indexOf("(") + 1, end);
  const fields = stat.slice(end + 2).split(" ");
  const args = cmdline.split("\0");
  return { name, state: fields[0], parent: Number(fields[1]), pgid: Number(fields[2]), terminal: Number(fields[4]), born: Number(fields[19]), args,
    client: agentBinaryFromPsRow(name, args.slice(0, 2).join(" ")) };
}

/** One process of a cgroup, or null when it cannot be read. */
export function readProcess(pid: number, proc = "/proc") {
  const stat = readKernelFile(proc + "/" + pid + "/stat");
  return stat ? parseProcess(stat, readKernelFile(proc + "/" + pid + "/cmdline")) : null;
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

// One agent client runs 21 to 23 threads. This leaves it room for a shell and
// four programs of its own size. Below it ordinary commands would fail to start.
const threadFloor = 128;

/** The limits one agent session has of its own, each valid without the other and without the hard ones. `hard` is its hard memory limit, if it has one. */
export function sessionLimits(config: Settings, ram: number, hard = 0, refuse: (message: string) => void = () => {}): Pick<Limits, "soft" | "tasks"> {
  const { agentSoftGiB: soft, agentThreads: tasks } = config;
  const most = hard || ram;
  const softFits = typeof soft === "number" && soft * GiB >= jobFloor && soft * GiB < most;
  const tasksFit = Number.isSafeInteger(tasks) && tasks! >= threadFloor;
  if (soft !== undefined && !softFits) {
    refuse("Ignoring agentSoftGiB " + JSON.stringify(soft) + " in memory-limits.json. It must be a number of at least " + jobFloor / GiB +
      " and below " + describe(most) + ", " + (hard ? "the hard limit of an agent session." : "the memory of this host."));
  }
  if (tasks !== undefined && !tasksFit) {
    refuse("Ignoring agentThreads " + JSON.stringify(tasks) + " in memory-limits.json. It must be a whole number of at least " + threadFloor + ".");
  }
  return { soft: softFits ? Math.floor(soft * GiB) : undefined, tasks: tasksFit ? tasks : undefined };
}

// The service and the slice are cgroups of their own. Shared watchers, dev
// servers and browsers that jobs start run beside the slice in the user
// manager, and so do sessions without a hard limit.
const outsideBytes = () => anonymousBytes(serviceDir) + Math.max(0, anonymousBytes(base) - anonymousBytes(sliceDir));

function settings(refuse: (message: string) => void = () => {}): Settings {
  const raw = readKernelFile(path.join(defaultConfigDir(), "memory-limits.json"));
  if (!raw) return {};
  try { return JSON.parse(raw) ?? {}; } catch { refuse("Invalid memory-limits.json, leaving its limits off"); }
  return {};
}

/** Whether this cgroup is a session's with only limits of its own. */
const inSessionSlice = (cgroup: string) => cgroup.includes("/" + sessionSlice + "/");

export function configuredLimits(kind: Kind, cgroup = readKernelFile("/proc/self/cgroup"), ram = os.totalmem()): Limits | undefined {
  if (process.platform !== "linux") return;
  // A shared process only leaves its caller's scope. It has no limit of its own.
  if (kind === "shared") return /\/cast-(agent|ci|ship)-[a-f0-9-]+\.scope$/.test(cgroup) ? { slice, total: 0, limit: 0 } : undefined;
  const refusals: string[] = [];
  const refuse = (message: string) => { refusals.push(message); };
  const config = settings(refuse);
  const enabled = config.enabled === true && process.env.CAST_MEMORY_LIMITS !== "off";
  const limits = enabled ? memoryLimits(kind, ram, outsideBytes(), config, Number(readKernelFile(sliceDir + "/memory.max")) || 0, refuse) : undefined;
  if (enabled && !limits) refuse("The daemon service and its watchers leave too little memory for a shared slice. New agents and Local CI start without hard memory limits until some of it is free.");
  const own = kind === "agent" ? sessionLimits(config, ram, limits?.limit, refuse) : {};
  if (refusals.length) warnOnce(refusals.join(" ")); else lastWarning = "";
  if (limits) return { ...limits, ...own };
  if (own.soft || own.tasks) return { slice: sessionSlice, total: 0, limit: 0, ...own };
  // Local CI that a session starts is not held to that session's own limits.
  if (kind === "ci" && inSessionSlice(cgroup)) return { slice: "app.slice", total: 0, limit: 0 };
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
  if (!limits?.total || managerProblem()) return Infinity;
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

// Reading files fills the cache up to the soft limit and raises the `high`
// counter in a healthy session, and taking cache back costs almost no time.
// `full` is the share of the last ten seconds in which every task that had work
// waited for memory at once, which includes the sleeps the kernel gives tasks
// of a scope above its soft limit. A loop measured on a 16 GB host passed 25
// after about 10 s, and without a soft limit it stayed under 0.2.
const slowedShare = 25;
// Slowed tasks sleep up to 2 s at a time, so the counter can stand still for a look or two.
const stillRising = 5_000;
// A longer gap between two looks (a suspended machine) says nothing about the time between.
const blindGap = 10_000;
const slowed = (pressure: string) => Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0) >= slowedShare;
const counter = (name: string, counters: string) => Number(new RegExp("^" + name + " (\\d+)", "m").exec(counters)?.[1] ?? 0);

// OOMPolicy=continue leaves the agent running when a child dies. The
// scope's Result alone cannot tell us that. The kernel names the victim in
// the journal, and the scope path there distinguishes concurrent kills.
const observed = new Set<string>();
export function observe(dir: string, unit: string, limits: Limits, report: MemoryReport) {
  observed.add(unit);
  const events = path.join(dir, "memory.events");
  let seen = 0;
  let high = 0;
  const told = new Set<string>();
  const patience = limits.patience ?? patient;
  let roseAt = -Infinity, lookedAt = 0, heldSince: number | undefined, wait = patience.first;
  let relief: Promise<void> | undefined;
  let telling = Promise.resolve();
  let lastPid: number | undefined;
  const killTold = new Map<string | undefined, number>();
  let last: string | undefined;
  let pending = Promise.resolve();
  const watchers: fs.FSWatcher[] = [];
  let threadsTold = false;
  let threadWatcher: fs.FSWatcher | undefined;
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
    const shared = !!limits.total && (victim?.aggregate ?? parentOom);
    const cap = shared ? "shared limit of " + describe(limits.total) : "limit of " + describe(limits.limit);
    last = "Linux killed " + who + " for memory. This workload has a " + cap + ".";
    const repeated = Date.now() - (killTold.get(victim?.name) ?? -Infinity) < sameKillQuiet;
    if (!repeated) killTold.set(victim?.name, Date.now());
    report(last, agentIn(dir), repeated ? undefined : shared ? sharedMeetsItAgain : meetsItAgain);
  }
  // Nothing died, so this is never a failed session, only a line for an agent that works on. Once per scope.
  // Finding the agent reads arguments, which can wait for a slowed process, so it is not done on the event loop.
  function tellOnce(message: string, agentAlive: () => Promise<boolean | undefined> = async () => (await import("./scopeBranches.js")).agentThere(dir)) {
    if (told.has(message)) return;
    told.add(message);
    telling = telling.then(async () => {
      const alive = await agentAlive();
      if (alive === false) warn(message); else report(message, alive);
    }).catch((error) => warn(String(error)));
  }
  // The soft limit slows a loop and does not stop it, and a slowed agent can hardly stop it either.
  async function relieve(soft: number) {
    const { agentThere, chooseBranch, describeEnded, endBranch, scopeMembers } = await import("./scopeBranches.js");
    const choice = chooseBranch(await scopeMembers(dir), soft);
    if ("end" in choice) {
      const ended = await endBranch(choice.end, dir);
      if (ended.length) report(describeEnded(ended) + ", because this session stayed above its soft memory limit of " + describe(soft) + ".", await agentThere(dir), meetsItAgain);
    } else if (choice.spare === "no agent") {
      tellOnce("This session stays above its soft memory limit. Codecast cannot tell which of its programs is the agent, so it ends none of them.", async () => undefined);
    } else {
      tellOnce("This session stays above its soft memory limit. " + (choice.spare === "agent" ? "The agent itself holds most of the memory" : "No single program in it uses much") + ", so Codecast ends nothing.", async () => true);
    }
  }
  function checkSoft(soft: number, over: number) {
    const now = Date.now();
    const back = slowed(readKernelFile(dir + "/memory.pressure"));
    if (over > high) roseAt = now;
    if (back && over > high) {
      tellOnce("This session is above its soft memory limit of " + describe(soft) + ", so Linux is slowing it down. If that goes on for " +
        patience.first / 1000 + " seconds, Codecast ends the programs in it that use the most memory.");
    }
    if (!back || now - roseAt > stillRising || now - lookedAt > blindGap) { heldSince = undefined; wait = patience.first; }
    lookedAt = now;
    if (!back || now - roseAt > stillRising || finished) return;
    heldSince ??= now;
    if (relief || now - heldSince < wait) return;
    relief = relieve(soft).catch((error) => warn("Could not relieve a session above its soft limit. " + String(error))).then(() => {
      relief = undefined;
      heldSince = Date.now();
      wait = patience.again;
    });
  }
  function inspect() {
    const counters = limits.limit || limits.soft ? readKernelFile(events) : "";
    // Before Linux 6.11 the counter also rose for a limit further up, which this scope's peak stays below.
    if (limits.tasks && !threadsTold && counter("max", readKernelFile(dir + "/pids.events")) && Number(readKernelFile(dir + "/pids.peak") || limits.tasks) >= limits.tasks) {
      tellOnce("This session reached its limit of " + limits.tasks + " threads. New programs in it fail with \"cannot fork\" until others in it end.");
      // A loop that goes on trying raises the counter with every failed start, and there is nothing more to say.
      threadsTold = true;
      threadWatcher?.close();
    }
    const over = counter("high", counters);
    if (limits.soft) checkSoft(limits.soft, over);
    high = over;
    const count = limits.limit ? counter("oom_kill", counters) : 0;
    if (count > seen) {
      seen = count;
      const parentOom = /^oom 0$/m.test(counters) && /^oom [1-9]/m.test(readKernelFile(path.join(dir, "..", "memory.events")));
      pending = pending.then(() => identify(true, parentOom));
    }
    // The scope empties (a closed pane, an agent that quit) before anyone asks.
    if (/^populated 0$/m.test(readKernelFile(dir + "/cgroup.events")) || !fs.existsSync(dir + "/cgroup.events")) void finish();
  }
  async function close() {
    stopWatching();
    clearInterval(poll);
    await Promise.all([pending, relief]);
    await telling;
    observed.delete(unit);
    if (!limits.limit) return;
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
  // The soft limit can raise `high` a hundred times a second. Look once a second instead.
  if (limits.soft) fallback();
  else try {
    const files = [...(limits.limit ? [events] : []), ...(limits.tasks ? [dir + "/pids.events"] : []), dir + "/cgroup.events"];
    for (const file of files) {
      const watcher = fs.watch(file, { persistent: false }, inspect);
      watchers.push(watcher);
      if (file.endsWith("/pids.events")) threadWatcher = watcher;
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

/** Every property of a workload's scope beside its process. Only a limit that is set appears. */
export function scopeProperties(kind: Kind, limits: Limits): string[][] {
  if (kind === "shared") return [];
  return [
    ["Slice", "s", limits.slice],
    ...(limits.limit ? [["MemoryMax", "t", String(limits.limit)]] : []),
    // With swap a session above its soft limit would fill the host's swap instead of slowing down.
    ...(limits.limit || limits.soft ? [["MemorySwapMax", "t", "0"]] : []),
    ...(limits.soft ? [["MemoryHigh", "t", String(limits.soft)]] : []),
    ...(limits.tasks ? [["TasksMax", "t", String(limits.tasks)]] : []),
    ["OOMPolicy", "s", kind === "ci" && limits.limit ? "kill" : "continue"],
  ];
}

export async function placeNewProcess(pid: number, kind: Kind, report: MemoryReport, limits = configuredLimits(kind)) {
  if (!limits) return;
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("missing child pid");
    const problem = managerProblem();
    if (problem) throw new Error(problem);
    const parent = base + limits.slice;
    const unit = "cast-" + kind + "-" + randomUUID() + ".scope";
    if (limits.total) {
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
      const limit = Math.min(total, limits.limit);
      limits = { ...limits, total, limit, soft: limits.soft && limits.soft < limit ? limits.soft : undefined };
    }
    const attached = () => readKernelFile("/proc/" + pid + "/cgroup").endsWith("/" + unit);
    try {
      await transient(unit, [["PIDs", "au", "1", String(pid)], ...scopeProperties(kind, limits)]);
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
    for (const [limit, file] of [[limits.soft, "memory.high"], [limits.tasks, "pids.max"]] as const) {
      if (limit && fs.existsSync(dir) && !fs.existsSync(dir + "/" + file)) warn("The user manager has no " + file + ", so that limit is not in force for this agent.");
    }
    if (kind !== "shared") return observe(dir, unit, limits, report);
  } catch (error) {
    warn("Starting " + kind + " without isolation. " + String(error).trim().split("\n").at(-1));
  }
}

/**
 * Takes up the sessions with a soft limit that an earlier daemon started: their limits hold in the kernel, but nothing
 * ends a loop in them. Only while this daemon's own settings have a soft limit, so a test's daemon leaves them alone.
 * `report` gets the scope's folder, because who is in it is known later than this. Returns how many were taken up.
 */
export function adoptScopes(report: (dir: string, ...news: MemoryNews) => void, root = base): number {
  if (!configuredLimits("agent")?.soft) return 0;
  let count = 0;
  for (const name of [slice, sessionSlice]) {
    let units: string[] = [];
    try { units = fs.readdirSync(root + name); } catch { /* No session runs in it. */ }
    for (const unit of units) {
      const dir = root + name + "/" + unit;
      const soft = Number(readKernelFile(dir + "/memory.high"));
      if (!unit.startsWith("cast-agent-") || observed.has(unit) || !(soft > 0)) continue;
      observe(dir, unit, { slice: name, total: 0, limit: 0, soft }, (...news) => report(dir, ...news));
      count++;
    }
  }
  return count;
}

const shipSlice = "codecastship.slice";

/** Whether work that ships is held back with the sessions: in the daemon's group, unless hard memory limits give them a slice of their own, or in the scope of a session with limits of its own. */
export const shipsAmongSessions = (cgroup: string, limitsOn: boolean) => inSessionSlice(cgroup) || (!limitsOn && cgroup.endsWith("/" + path.basename(serviceDir)));

/**
 * Moves this process, and what it starts, out of the sessions' group into one of its own, so a release or a landing gets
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

export type MemoryKillSync = Pick<SyncService, "setSessionError" | "enqueueUserMessage"> & {
  addMessage(m: { conversationId: string; messageUuid: string; role: "system"; subtype: string; content: string; timestamp: number }): Promise<unknown>;
};

/**
 * News with advice goes to an agent that works on as a message from codecast, which people see in the thread too. The
 * rest, and what the server would not deliver (a killed session, one held to its brief), is a line that only people
 * see. session_error is for an agent that is gone: the apps show it as failed.
 */
export async function reportMemoryKill(sync: MemoryKillSync, conversationId: string, ...[message, agentAlive, advice]: MemoryNews) {
  if (agentAlive && advice) {
    const notice = formatSessionMessage("unknown", message + " " + advice, { name: "codecast", intent: "inform" });
    if (await sync.enqueueUserMessage(conversationId, notice, memoryNoticeClientId(randomUUID())).catch((error) => warn("Could not tell the agent. " + String(error)))) return;
  }
  if (agentAlive !== false) await sync.addMessage({ conversationId, messageUuid: `memory-kill-${randomUUID()}`, role: "system", subtype: "informational", content: message + (agentAlive ? " The agent is still running." : ""), timestamp: Date.now() });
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
