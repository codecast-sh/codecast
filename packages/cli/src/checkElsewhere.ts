/**
 * `cast check --elsewhere` (ct-112974): a project this machine gives no verdict
 * is checked on another machine that has the room, through `cast run`, and that
 * machine's verdict is the answer. That is one its admission refuses (no room
 * for its learned size, or still queued for memory when the queue's wait ran
 * out), one whose pass outlived the wait or whose watcher died, and one the
 * ask's time here ran out for before its turn (HERE_BUDGET_MS). The change flow's Check asks this way, so a run on a
 * short machine carries on instead of stopping at "Not checked here".
 *
 * The machines are the hosts `cast run` picks among on its own (`cast run
 * hosts`): running ones with room first, least loaded first, then stopped ones,
 * which a run wakes. Each is tried in turn until one gives a verdict (0 clean,
 * 1 type errors). A machine that answers anything else (it could not hold the
 * program either, its queue stayed full, the run failed) is noted and the next
 * one tried. When every one of them is full, one more of this person's hosts is
 * added (hosts/adopt.ts) and tried, until one has room or there is none left. A
 * program this machine could not hold with every watcher stopped goes to them
 * first, while the rest are checked here (sendUnfit). With no verdict anywhere the exit says what asking again could do
 * (checkRefusedElsewhere), and the words name every machine tried, why each
 * gave none, and what to do about it.
 */

import { policyRefusal } from "./config/managedPolicy.js";
import type { HostInfoWire } from "./run/hostRunner.js";
import type { CloudHost } from "./browser/cloudHost.js";
import type { HostRoom } from "./run/cli.js";
import { setPlacesAway } from "./checkPlaces.js";
import { CheckFailure, hasRealErrors, summarize, type FailureKind, type GivenUp, type ProjectOutcome, type ShortHere } from "./checkOutcome.js";
import { BUILTIN_JOBS } from "./run/client.js";
import { EXIT_BUSY, EXIT_INFRA } from "./infraExit.js";
import { queueMark, STILL_ON_HOST, STILL_RUNNING, type QueueMark } from "./stationQueue.js";

/**
 * What this machine could not judge and another machine may: its admission saying no, a pass here that outlived the
 * wait, a watcher that died here, or no node or bun to check with. A dead one was only ever asked again here, and web's died twice on one host, of
 * a full heap and then with no reason logged, while no other machine was tried (ct-116010, Dec 21). Asking again here
 * for a slow pass waited out Verify's hour on a starved or wedged watcher: sim on Ashot Main Mac never finished in 58 min while web and mobile passed (ct-113748, Dec 21).
 */
export const REFUSED_HERE: ReadonlySet<FailureKind> = new Set<FailureKind>(["no-room", "busy", "wait-elapsed", "heap", "died", "no-node", "no-bun"]);

/**
 * How long one `cast check --elsewhere` asks this machine, across all its projects. They are asked in turn, or side
 * by side when there is room, each with a wait of its own, and the hosts only after the last: eight cold programs on a loaded host used up Verify's hour
 * in one ask that had sent nothing anywhere (ct-115826, Dec 21). With ELSEWHERE_BUDGET_S it leaves flow-check time
 * to ask again.
 */
export const HERE_BUDGET_MS = 25 * 60_000;
/** The longest one project is waited on, and the least worth starting a pass for. */
const PROJECT_WAIT_MS = 20 * 60_000;
const MIN_HERE_MS = 2 * 60_000;

/**
 * How long to wait on one project here, `spentMs` into the ask; null when the time is spent, so it goes to a host
 * unasked. A watcher between passes (`warm`) is asked however late it is, since it answers at once.
 */
export function waitHere(spentMs: number, warm: boolean): number | null {
  const left = HERE_BUDGET_MS - spentMs;
  if (left >= MIN_HERE_MS) return Math.min(PROJECT_WAIT_MS, left);
  return warm ? MIN_HERE_MS : null;
}

/**
 * What `cast run`'s built-in `cast check` job asks of a host. The host's runner admits the job by it once it has runs
 * active, so a host with less free is passed over even when this machine learned a smaller program.
 */
export const JOB_NEED_GB = BUILTIN_JOBS.find((j) => j.name === "cast check")?.memoryGb ?? 8;

/**
 * The time one `cast check --elsewhere` may spend across every host. flow-check.sh asks again while no machine has
 * room, and stops an ask still running at its own deadline inside its station's timeout, so the stop
 * names the machines tried rather than the runner killing Verify with a 124 that reads as a failed check.
 */
export const ELSEWHERE_BUDGET_S = 1200;
/** A host given less than this would only start a first pass it cannot finish. */
const MIN_HOST_WAIT_S = 120;
/** The most one host's run may take before the next is tried. */
const HOST_WAIT_S = 1500;

export type Tried = {
  machine: string;
  why: string;
  /** It has no room now (memory, disk, slots or queue), or did not answer. Only when every host is full is another added. */
  full?: true;
  /** Empty, it still could not hold the program: waiting for it is pointless. */
  tooSmall?: true;
};

export type ElsewhereResult =
  | { exit: 0 | 1; machine: string; tried: Tried[] }
  | { exit: 2; tried: Tried[]; /** With no machine tried: why, in the stop's words. */ none?: string; /** Every machine that could ever take it was looked at. */ allSeen?: true };

export interface ElsewhereDeps {
  /** Every host cast would pick on its own, with its room (runHostRoom). */
  hosts: () => Promise<HostRoom[]>;
  /** Why this machine may send nothing to a cloud host (a profile or the team turned them off), or null. */
  refusal: () => string | null;
  /** Aborted once the answer no longer matters: nothing more is asked or added, and a run on a host is cancelled. */
  signal?: AbortSignal;
  /** Why no host was offered at all (noneOffered). */
  noneOffered?: () => Promise<string>;
  /** Add one of this person's own hosts for checks, none of `have` (hosts/adopt.ts adoptForCheck). */
  adopt: (have: string[]) => Promise<{ adopted?: { id: string }; why?: string; noOther?: true }>;
  /** `cast check <projects>` on that host through `cast run`, waiting at most `maxWaitS`. */
  run: (host: string, projects: string[], maxWaitS: number) => Promise<{ code: number; /** Why it failed, as it said itself (failureSaid). */ said?: string; /** The projects it said it compiles on. */ left?: string[] }>;
  note: (line: string) => void;
  /** Stop the watcher this ask gave up on, now that another machine has judged the project (stopGivenUp). */
  retire: (project: string, gaveUp: GivenUp) => Promise<unknown>;
  /** What says whether the ask only waits (by default, this process's own). */
  mark?: QueueMark;
  /** Seconds since the search began (a clock tests can move). */
  elapsedS?: () => number;
}

const gb = (n: number) => `${n.toFixed(1)} GB`;

/** Why a host that answered has no room for `needGb`, or null when it has: pickHost's own test (run/transport.ts), in words. */
export function noRoomWhy(info: HostInfoWire, needGb: number): string | null {
  if (info.memAvailGb - needGb < 1) return `${gb(info.memAvailGb)} free, needs ${gb(needGb + 1)}`;
  if (info.active >= info.slots) return `all ${info.slots} run slot${info.slots === 1 ? "" : "s"} busy`;
  if (info.diskFreeGb !== undefined && info.diskFreeGb < 5) return `${gb(info.diskFreeGb)} disk free`;
  return null;
}

/** What a host's `cast check` exit says when it is not a verdict. */
function exitWhy(code: number, said?: string): string {
  const why = said ? `: ${said}` : "";
  switch (code) {
    case 2: return "could not hold the typecheck either (exit 2)";
    case 75: return "its queue stayed full (exit 75)";
    case 124: return "the check outlived the wait (exit 124)";
    case 70: return `the run failed there (exit 70)${why}`;
    case 130: return "cancelled (exit 130)";
    default: return `exited ${code}${why}`;
  }
}

/** The lines cast run prints while all is well, which can be its last before the command itself fails on the host. */
const RUN_PROGRESS = /^(run \S+ on |running on |queued|picked )/;

/**
 * The line of a host run's stderr that says why it failed: the check's own (`✗ web: …`), else cast run's last word. A
 * run the host's runner ended (no such program, killed) has its reason in the hint alone, after a progress line. A run
 * record cuts the middle of a long output, so a stop that said only "exit 70" left the cause unknown (ct-116128, Dec 21).
 */
export function failureSaid(stderr: string): string | undefined {
  const lines = stderr.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).reverse();
  const after = (prefix: string, not = /^$/) => lines.find((l) => l.startsWith(prefix) && !not.test(l))?.slice(prefix.length);
  const last = after("cast: ", /^cast: (hint|unjudged|still running( on a host)?): /);
  const said = (after("✗ ") ?? (last && !RUN_PROGRESS.test(last) ? last : after("cast: hint: ")))?.replace(/\.$/, "");
  return said && said.length > 200 ? `${said.slice(0, 199)}…` : said;
}

const NO_HOST = "no other machine is registered to take it (`cast run hosts` lists none)";
const NONE_FREE = "no registered host a typecheck can go to is known to be free for any work (`cast run hosts` says why)";
const NONE_SUITED = "no registered host takes a typecheck by itself: each is a Mac or has no address (`cast remote hosts` lists them)";

/** Why none of these registered hosts was offered: one cast picks by itself is left out only while it is reserved, or while nobody can say whether it is. */
export async function noneOffered(hosts: CloudHost[]): Promise<string> {
  const { pickedUnnamed } = await import("./browser/cloudHost.js");
  return hosts.some(pickedUnnamed) ? NONE_FREE : hosts.length ? NONE_SUITED : NO_HOST;
}

export async function checkElsewhere(projects: string[], needGb: number, deps: ElsewhereDeps, budgetS = ELSEWHERE_BUDGET_S): Promise<ElsewhereResult> {
  const began = Date.now();
  const mark = deps.mark ?? queueMark;
  const elapsedS = deps.elapsedS ?? (() => (Date.now() - began) / 1000);
  const tried: Tried[] = [];
  // Asked before anything is added or sent: `cast run` refuses with exit 1, which would read as type errors.
  const refusal = deps.refusal();
  if (refusal) return { exit: 2, tried, none: `no other machine was asked: ${refusal.trim().split("\n")[0]!.replace(/\.$/, "")}` };
  let none: string | undefined;
  let allSeen: true | undefined;
  const looked = new Set<string>();
  const added = new Set<string>();
  while (!deps.signal?.aborted) {
    const hosts = (await deps.hosts()).filter((h) => !looked.has(h.id));
    for (const h of hosts) looked.add(h.id);
    for (const id of added) if (!looked.has(id)) { looked.add(id); tried.push({ machine: id, why: "did not answer", full: true }); }
    const roomy: Array<{ id: string; info: HostInfoWire }> = [];
    const stopped: string[] = [];
    for (const h of hosts) {
      if (h.stopped) stopped.push(h.id);
      else if (!h.info) tried.push({ machine: h.id, why: `did not answer (${h.error ?? "no answer"})`, full: true });
      else {
        const tooSmall = h.info.memTotalGb - needGb < 1;
        const why = tooSmall ? `${gb(h.info.memTotalGb)} in total, needs ${gb(needGb + 1)}` : noRoomWhy(h.info, needGb);
        if (why) tried.push({ machine: h.id, why, full: true, ...(tooSmall ? { tooSmall } : {}) });
        else roomy.push({ id: h.id, info: h.info });
      }
    }
    // Least load per core first, then the most memory free: the order pickHost takes.
    roomy.sort((a, b) => a.info.load1 / a.info.cpus - b.info.load1 / b.info.cpus || b.info.memAvailGb - a.info.memAvailGb);
    const order = [...roomy.map((r) => ({ id: r.id, how: `${gb(r.info.memAvailGb)} free` })), ...stopped.map((id) => ({ id, how: "stopped, waking it" }))];
    for (const { id, how } of order) {
      if (deps.signal?.aborted) break;
      // Every host shares one budget: one left with too little time is named as not tried rather than started.
      const left = Math.floor(budgetS - elapsedS());
      if (left < MIN_HOST_WAIT_S) { tried.push({ machine: id, why: `not tried: the ${Math.round(budgetS / 60)} min for checking elsewhere ran out` }); continue; }
      // flow-check.sh reads this one.
      deps.note(`checking ${projects.join(" ")} on ${id} (${how}), since this machine gave it no verdict`);
      const worked = mark.work();
      if (!worked) { tried.push({ machine: id, why: "not tried: the check was stopped while it was queued" }); break; }
      let ran: Awaited<ReturnType<ElsewhereDeps["run"]>>;
      try {
        setPlacesAway(projects, true);
        ran = await deps.run(id, projects, Math.min(HOST_WAIT_S, left));
        if (ran.code === 0) for (const p of projects) mark.pass(p);
        // The host keeps a pass that outlived its wait, and the next ask may pick it up there. Its exit names one kind of
        // failure, so a pass of several can run on whatever it was; 124 is this side's wait, which ends before the host says.
        const running = ran.code === 124 ? projects : projects.filter((p) => ran.left?.includes(p));
        if (running.length) mark.leftRunning(running);
      } finally { worked(); setPlacesAway(projects, false); }
      const { code, said } = ran;
      if (code === 0 || code === 1) return { exit: code, machine: id, tried };
      tried.push({ machine: id, why: exitWhy(code, said), ...(code === 2 || code === EXIT_BUSY ? { full: true } : {}) });
    }
    // One more only when every one it has is full, a single one at a time: each puts this machine's key on that host.
    if (deps.signal?.aborted || !tried.every((t) => t.full) || budgetS - elapsedS() < MIN_HOST_WAIT_S) break;
    const { adopted, why, noOther } = await deps.adopt([...looked]);
    if (noOther) allSeen = true;
    if (!adopted && tried.length && why) deps.note(`every host is full, and no other was added: ${why}`);
    if (!adopted && !tried.length) none = `${(await deps.noneOffered?.()) ?? NO_HOST}${why ? `, and none was added: ${why}` : ""}`;
    if (!adopted || looked.has(adopted.id)) break;
    added.add(adopted.id);
  }
  return { exit: 2, tried, ...(none ? { none } : {}), ...(allSeen && { allSeen }) };
}

/** The program is too big for this machine even when nothing else runs on it. */
const neverHere = (short: ShortHere | undefined): boolean => !!short && short.needBytes > short.wholeBytes;

/** Why this machine gave a project no verdict, in the words a stop shows beside the machines tried. */
function hereWhy({ kind, detail }: CheckFailure): string {
  switch (kind) {
    case "no-room": {
      const { short } = detail;
      if (!short) return "no room for the typecheck";
      return `${neverHere(short) ? `can hold ${gb(short.wholeBytes / 2 ** 30)} at most` : `can free ${gb(short.roomBytes / 2 ** 30)} now`}, needs ${gb(short.needBytes / 2 ** 30)}`;
    }
    case "busy": return "its typecheck queue stayed full";
    case "wait-elapsed": return detail.unasked ? "its time ran out before the typecheck's turn" : "its typecheck pass outlived the wait";
    case "heap": return "its typecheck watcher ran out of heap";
    case "no-node": return "no node to run tsc";
    case "no-bun": return "no bun to check with";
    default: return "its typecheck watcher died";
  }
}

// Short on purpose: a stop shows 400 characters (runFailure.ts outputSummary), and the hosts come before this.
const ADD_BIGGER = "Add a bigger host (`cast run hosts`), then check again";
const MAKE_ROOM = "Free memory on one or add a host (`cast run hosts`), then check again";

/** The one line a stop shows when no machine gave a verdict: every machine tried, why each gave none, and what to do. */
export function nowhereWords(projects: string[], tried: Tried[], here: string, remedy = MAKE_ROOM, none = NO_HOST): string {
  const names = projects.join(" ");
  const others = tried.length
    ? tried.map((t) => `${t.machine} (${t.why})`).join(", ")
    : none;
  return `no machine could check ${names}: this one (${here}); ${others}. ${remedy}`;
}

/**
 * `cast run`'s arguments for `cast check <projects>` on one host. The id goes inline: after a bare `--host`, cast run
 * takes the next word as a host only when it is a registered one, and would otherwise run it as the command. A host's
 * own queue may hold the run a while; a pass that outlives the wait sends the check to the next host.
 */
export const remoteCheckArgv = (host: string, projects: string[], maxWaitS = HOST_WAIT_S): string[] =>
  ["run", `--host=${host}`, "--queue-wait", String(Math.min(300, maxWaitS)), "--max-wait", String(maxWaitS), "--", "cast", "check", ...projects];

/**
 * A host run's stderr, passed on to `write` a line at a time. Its `cast: still running:` line is about that host, so it
 * goes on as STILL_ON_HOST: flow-check.sh reads the other as a pass on this machine. The end says why it failed and what
 * it compiles on.
 */
export function hostWords(write: (text: string) => void): { hear: (text: string) => void; end: () => { said?: string; left: string[] } } {
  let kept = "";
  let partial = "";
  const left: string[] = [];
  const pass = (text: string) => {
    if (text) write(text.replace(new RegExp(`^${STILL_RUNNING}(.*)`, "gm"), (_, names: string) => { left.push(...names.trim().split(/\s+/)); return STILL_ON_HOST + names; }));
  };
  return {
    hear: (text) => {
      kept = (kept + text).slice(-16_384);
      partial += text;
      const whole = partial.lastIndexOf("\n") + 1;
      pass(partial.slice(0, whole));
      partial = partial.slice(whole);
    },
    end: () => { pass(partial); partial = ""; return { said: failureSaid(kept), left }; },
  };
}

/** The real machines and runs: the hosts `cast run` picks among, and `cast run --host <id> -- cast check <projects>` from `root`, its output streamed here. */
export const realDeps = (root: string, note: (line: string) => void, signal?: AbortSignal): ElsewhereDeps => ({
  signal,
  refusal: () => policyRefusal("cloud_hosts_disabled"),
  hosts: async () => {
    const { checkHostRoom, runHostRoom } = await import("./run/cli.js");
    const hosts = await runHostRoom();
    if (process.env.CAST_RUN_LOCAL_HOST) return hosts;
    return [...hosts, ...(await checkHostRoom()).filter((c) => !hosts.some((h) => h.id === c.id))];
  },
  noneOffered: async () => noneOffered((await import("./browser/cloudHost.js")).readHosts()),
  adopt: async (have) => {
    if (process.env.CAST_RUN_LOCAL_HOST) return { why: "CAST_RUN_LOCAL_HOST stands in for every host" };
    const r = await (await import("./hosts/adopt.js")).adoptForCheck(note, { have, signal });
    // A line of its own, which flow-check.sh repeats where the run record keeps it.
    if (r.adopted) console.error(`cast: adopted: ${r.adopted.machine} may now send typechecks, and nothing else, to ${r.adopted.host} (undo there: \`cast hosts rm ${r.adopted.id}\`)`);
    return r;
  },
  run: async (host, projects, maxWaitS) => {
    const { spawn } = await import("./proc.js");
    const { selfExecArgv } = await import("./selfExec.js");
    const [command, ...args] = selfExecArgv(...remoteCheckArgv(host, projects, maxWaitS));
    return new Promise((resolve) => {
      const child = spawn(command!, args, { cwd: root, stdio: ["ignore", "inherit", "pipe"] });
      const heard = hostWords((text) => process.stderr.write(text));
      child.stderr!.setEncoding("utf-8").on("data", heard.hear);
      // An interrupt is what cancels the run on the host too: any other signal only stops following it. That call takes up to 15 s.
      const cancel = () => { child.kill("SIGINT"); setTimeout(() => child.kill("SIGKILL"), 20_000).unref(); };
      if (signal?.aborted) cancel(); else signal?.addEventListener("abort", cancel, { once: true });
      child.on("error", (err) => resolve({ code: 70, said: err.message }));
      child.on("close", (code) => resolve({ code: code ?? 70, ...heard.end() }));
    });
  },
  retire: (project, gaveUp) => stopGivenUp(root, project, gaveUp),
  note,
});

/**
 * Stop the watcher an ask gave up on, and say whether it was stopped. The host took minutes to answer, so the state is
 * read again under the lock an ask takes to start or stop one: only the same watcher, still in the same pass, with no
 * ask since, is stopped. An ask still waiting refreshes askedAt every ASK_HEARTBEAT_MS, so until two of those have
 * passed its silence proves nothing. A watcher left alone gives itself up once nobody asks (watcherExit).
 */
export async function stopGivenUp(root: string, project: string, gaveUp: GivenUp, now: () => number = Date.now): Promise<boolean> {
  const { ASK_HEARTBEAT_MS, lockFor, logWatcherEvent, readWatchState, stopWatcher, watchDir } = await import("./check.js");
  const dir = watchDir(root, project);
  try {
    const release = await lockFor(`${dir}/start.lock`, { describe: `cast check ${project}` });
    try {
      const s = readWatchState(dir);
      const same = s?.inProgress && s.pid === gaveUp.pid && s.startedAt === gaveUp.startedAt && s.passStartedAt === gaveUp.passStartedAt;
      if (!same || s.askedAt !== gaveUp.askedAt || now() - gaveUp.at < 2 * ASK_HEARTBEAT_MS) return false;
      await stopWatcher(dir, s.pid, (pid) => process.kill(pid, "SIGTERM"));
      logWatcherEvent("stop", { project, root }, "another machine judged it after its pass here outlived the wait");
      return true;
    } finally {
      release();
    }
  } catch {
    // Its lock is held, or it did not stop: the host's verdict stands either way.
    return false;
  }
}

/** No machine gave a verdict: the stop's words, the exit, and whether none could hold it even when empty (`unfit`). */
export type Nowhere = { words: string; exit: number; unfit?: true };

/**
 * The projects this machine could not hold with every watcher stopped (`outcomes`, shortHere), sent to a host at once
 * rather than after the ones checked here. `orEnd` waits on one of those meanwhile, and gives it up when no machine
 * could ever hold the sent ones: the change gets no verdict without them, so the ask ends in seconds and says so. A
 * watcher it started keeps its pass, which the next ask picks up.
 */
export function sendUnfit(root: string, outcomes: ProjectOutcome[], deps: ElsewhereDeps, needOf: (project: string) => number | null) {
  const names = outcomes.map((x) => x.project).join(" ");
  const ended = () => new CheckFailure(`not waited for, since no machine is big enough for ${names}`, "wait-elapsed", { unasked: true });
  let over = false;
  const done = checkRefusedElsewhere(root, outcomes, deps, needOf);
  const end = done.then((nowhere) => {
    if (!nowhere?.unfit) return new Promise<never>(() => {});
    over = true;
    throw ended();
  });
  end.catch(() => {});
  return { done, orEnd: async <T>(ask: () => Promise<T>): Promise<T> => { if (over) throw ended(); return Promise.race([ask(), end]); } };
}

/**
 * The projects this machine gave no verdict another may (REFUSED_HERE), checked elsewhere. On a verdict their outcomes become that machine's
 * (so `summarize` reads them as checked) and the result is null. With none anywhere, the words naming every
 * machine tried, and the exit: 2 when this machine had no room for a program (asking it again would not help),
 * 75 when its queue only stayed full or its pass outlived the wait, so flow-check.sh asks again and the program may
 * fit, or that pass may have finished, by then; 70 when its watcher died, which flow-check.sh asks once more.
 * A run with real type errors already has its verdict and goes nowhere.
 */
export async function checkRefusedElsewhere(
  root: string,
  outcomes: ProjectOutcome[],
  deps: ElsewhereDeps,
  needOf: (project: string) => number | null,
): Promise<Nowhere | null> {
  if (outcomes.some(hasRealErrors)) return null;
  const refused = outcomes.filter((x): x is Extract<typeof x, { failure: unknown }> => "failure" in x && REFUSED_HERE.has(x.failure.kind));
  if (!refused.length) return null;
  const projects = refused.map((x) => x.project);
  const learned = projects.map(needOf).filter((n): n is number => n !== null);
  const needGb = Math.max(JOB_NEED_GB, ...learned.map((n) => n / 2 ** 30));
  const result = await checkElsewhere(projects, needGb, deps);
  if (result.exit === 2) {
    // A pass that outlived the wait keeps running here, and flow-check's next ask may pick it up: 75 asks again.
    const noRoom = refused.some((x) => x.failure.kind === "no-room");
    const busy = refused.some((x) => x.failure.kind === "busy");
    const slow = refused.some((x) => x.failure.kind === "wait-elapsed");
    const whys = [...new Set(refused.map((x) => hereWhy(x.failure)))];
    const live = refused.find((x) => x.failure.detail.live)?.failure.detail.live;
    // A line of its own, which flow-check.sh repeats beside its stop: in the stop's one line it pushed the hosts out.
    if (live) deps.note(`typecheck queue held by ${live}`);
    const here = whys.length === 1 ? whys[0]! : refused.map((x) => `${x.project}: ${hereWhy(x.failure)}`).join(", ");
    // Room mends only what lacked it: each kind of dead watcher keeps the remedy cast check gives for it (summarize).
    const unfit = refused.every((x) => neverHere(x.failure.detail.short)) && !!result.allSeen && result.tried.every((t) => t.tooSmall);
    const remedies = unfit ? [ADD_BIGGER] : noRoom || busy || slow ? [MAKE_ROOM] : [];
    for (const kind of ["heap", "no-node", "no-bun", "died"] as const) {
      const hint = summarize(refused.filter((x) => x.failure.kind === kind)).hint;
      if (hint) remedies.push(hint[0]!.toUpperCase() + hint.slice(1));
    }
    return { ...(unfit ? { unfit } : {}), words: nowhereWords(projects, result.tried, here, remedies.join(". "), result.none), exit: noRoom ? 2 : busy || slow ? EXIT_BUSY : EXIT_INFRA };
  }
  deps.note(`${result.machine} checked ${projects.join(" ")}: ${result.exit === 0 ? "clean" : "type errors (above)"}`);
  // A pass here that outlived the wait is stopped once another machine has judged it: a starved or wedged watcher
  // would otherwise hold this machine's memory for an answer nobody waits on any more. A bun run carries no gaveUp:
  // it ends itself at STUCK_PASS_MS, and another ask may be sharing it.
  for (const x of refused) {
    if (x.failure.detail.gaveUp) await deps.retire(x.project, x.failure.detail.gaveUp);
    outcomes[outcomes.indexOf(x)] = { project: x.project, errors: result.exit, machine: result.machine };
  }
  return null;
}
