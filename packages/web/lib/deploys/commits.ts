// The Deploys page's commit list as data (deploys.md DP22): every change of the team's repositories once, in the order
// it goes live. On its way (a Ship run, not on main), next deploy (on main, not live everywhere it goes), live. A
// commit several targets carry is one row naming each. Pure: no store, no React.
import { splitQueue, type CommitCiState, type ShippingRun, type ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import { queueCommits, shipperOf, type DeployLine, type SessionRef } from "./board";
import { deployTimes, left, plus, toMain, type Span, type Trips } from "./forecast";
import type { ChangeStatus } from "./status";
import { isGoing, productionOf, prOfSubject, targetName, targetNow, type DeployProductionRow, type DeployTargetRow, type TeamDeployRow } from "./targets";

/** One target of a commit on main. `failed`: the newest try did not go live, so it waits for the next. */
export type Stop = { target: string; /** The target as people see it. */ name: string; state: "live" | "going" | "waiting" | "failed"; deploy: string | null; at: number | null; eta: Span | null; held: "paused" | "press" | "ci" | null };

export type MainCommit = {
  key: string; repository: string; sha: string; subject: string; pr: number | null; author: string | null;
  session: SessionRef | null; tasks: string[]; insertions?: number; deletions?: number; ci: CommitCiState | null;
  /** Its place in the list: when it reached main while it waits, when it last went live once it has. */
  at: number;
  stops: Stop[];
  /** Targets of its repository, as people see them, whose queue could not be read, so whether it still waits there is not known. */
  unread: string[];
};

/** A target whose queue says nothing about what waits. `reading`: its answer is still on its way. */
export type UnreadTarget = { target: string; name: string; repository: string; reading: boolean };

const keyOf = (repository: string, sha: string) => `${repository.toLowerCase()}@${sha.slice(0, 7).toLowerCase()}`;

export function commitsOnMain(o: {
  targets: ReadonlyArray<DeployTargetRow>; deploys: ReadonlyArray<TeamDeployRow>; productions: ReadonlyArray<DeployProductionRow>;
  shippers: ReadonlyArray<ShippingShipper>; lines?: ReadonlyMap<string, ReadonlyArray<DeployLine>>; now: number;
}): { next: MainCommit[]; live: MainCommit[]; unlisted: number; unread: UnreadTarget[] } {
  const credit = shipperOf(o.shippers);
  const all = new Map<string, MainCommit>();
  const put = (c: Omit<MainCommit, "key" | "stops" | "unread">, stop: Stop) => {
    const key = keyOf(c.repository, c.sha);
    const had = all.get(key);
    if (!had) { all.set(key, { ...c, key, stops: [stop], unread: [] }); return; }
    // What waits on a target is judged before what its earlier deploys carried, so a rolled back commit reads as waiting.
    if (!had.stops.some((s) => s.target === stop.target)) had.stops.push(stop);
    had.at = Math.max(had.at, c.at);
    had.session ??= c.session; had.pr ??= c.pr; had.author ??= c.author;
    had.insertions ??= c.insertions; had.deletions ??= c.deletions;
    for (const t of c.tasks) if (!had.tasks.includes(t)) had.tasks.push(t);
  };
  let unlisted = 0;
  const unread: UnreadTarget[] = [];
  const reads = o.targets.map((t) => ({ t, n: targetNow(t, o.deploys) }));
  for (const { t, n } of reads) {
    if (t.record_only) continue;
    if (!t.queue.known || t.queue.reading) { unread.push({ target: t.name, name: targetName(t), repository: t.repository, reading: !!t.queue.reading }); continue; }
    const { going, sending, next } = splitQueue(queueCommits(t.queue.groups), n.history, t.queue.head_sha);
    const took = left(deployTimes(n.history), 0);
    const goingEta = going && isGoing(going) ? left(deployTimes(n.history), o.now - going.created_at) : null;
    const held: Stop["held"] = productionOf(o.productions, t)?.pause ? "paused" : t.runs !== "push" && t.policy === "press" ? "press" : t.runs !== "push" && t.queue.head_ci === "failed" ? "ci" : null;
    // The next deploy starts once the one going out is done.
    const nextEta = held || !took ? null : going ? goingEta && plus(goingEta, took) : took;
    unlisted = Math.max(unlisted, t.queue.commits - t.queue.shown);
    for (const c of [...sending, ...next]) {
      const isSending = sending.includes(c);
      const tasks = c.tasks.flatMap((x) => (x.short_id ? [x.short_id] : []));
      const own: SessionRef | null = c.session ? { id: c.session.conversation_id, short_id: c.session.short_id, title: c.session.title, user_id: c.session.user_id ?? null, priority: null } : null;
      const { pr, subject } = prOfSubject(c.subject);
      put(
        { repository: t.repository, sha: c.sha, subject, pr: c.pr_number ?? pr, author: c.author, session: credit({ sha: c.sha, at: c.at, tasks }, own), tasks, insertions: c.insertions, deletions: c.deletions, ci: c.ci, at: c.main_at ?? c.at },
        isSending ? { target: t.name, name: targetName(t), state: "going", deploy: going!.short_id, at: null, eta: goingEta, held: null }
          : { target: t.name, name: targetName(t), state: n.failed && !going ? "failed" : "waiting", deploy: n.failed && !going ? n.failed.short_id : null, at: null, eta: nextEta, held },
      );
    }
  }
  for (const { t, n } of reads) {
    // Oldest first, so a commit an earlier deploy already took out keeps that deploy.
    for (const d of n.history.filter((x) => x.status === "live" && x.action === "deploy").reverse()) {
      const went = d.live_at ?? d.created_at;
      const info = new Map(d.sessions.map((s) => [s.conversation_id, s]));
      const lines = new Map((o.lines?.get(d._id) ?? []).map((l) => [l.sha, l]));
      for (const c of d.commit_rows ?? []) {
        const s = c.conversation_id ? info.get(c.conversation_id) : undefined;
        const own: SessionRef | null = c.conversation_id ? { id: c.conversation_id, short_id: s?.short_id ?? null, title: s?.title ?? null, user_id: s?.user_id ?? null, priority: null } : null;
        const { pr, subject } = prOfSubject(c.subject), l = lines.get(c.sha);
        put(
          { repository: t.repository, sha: c.sha, subject, pr: l?.pr_number ?? pr, author: c.author ?? null, session: credit({ sha: c.sha, at: d.created_at, tasks: c.tasks ?? [] }, own), tasks: [...(c.tasks ?? [])], insertions: l?.insertions, deletions: l?.deletions, ci: null, at: went },
          { target: t.name, name: targetName(t), state: "live", deploy: d.short_id, at: went, eta: null, held: null },
        );
      }
    }
  }
  const rows = [...all.values()];
  for (const c of rows) c.unread = unread.filter((u) => u.repository === c.repository && !c.stops.some((s) => s.target === u.target)).map((u) => u.name);
  const isLive = (c: MainCommit) => c.stops.every((s) => s.state === "live");
  const order = (a: MainCommit, b: MainCommit) => b.at - a.at;
  return { next: rows.filter((c) => !isLive(c)).sort(order), live: rows.filter(isLive).sort(order), unlisted, unread };
}

/** When the last target still owed goes live; null while any of them has no time, or may owe it unread. */
export function liveIn(c: Pick<MainCommit, "stops" | "unread">): Span | null {
  const owed = c.stops.filter((s) => s.state !== "live");
  if (!owed.length || c.unread.length || owed.some((s) => !s.eta)) return null;
  return owed.map((s) => s.eta!).reduce((a, b) => (b.mid > a.mid ? b : a));
}

/** The newest deploys whose commits the live rows shown came with: their lines are read for these alone. */
export function deploysShown(live: ReadonlyArray<MainCommit>, deploys: ReadonlyArray<Pick<TeamDeployRow, "_id" | "short_id">>): string[] {
  const id = new Map(deploys.map((d) => [d.short_id, d._id]));
  return [...new Set(live.flatMap((c) => { const x = id.get(c.stops[0]?.deploy ?? ""); return x ? [x] : []; }))];
}

export type OnItsWay = { run: ShippingRun; status: ChangeStatus; main: ReturnType<typeof toMain>; live: Span | null };

/** Changes on their way, furthest from live first: those nothing can time, then the longest wait down to the next to land. */
export function onTheirWay(items: ReadonlyArray<{ run: ShippingRun; status: ChangeStatus }>, o: { trips: Trips; deploy: Span | null; now: number }): OnItsWay[] {
  const rows = items.map(({ run, status }) => { const main = toMain(run, status, o.trips, o.now); return { run, status, main, live: main && o.deploy ? plus(main, o.deploy) : null }; });
  const place = (x: OnItsWay) => x.status.place ?? 0;
  const tier = (x: OnItsWay) => (x.status.kind === "line" ? 2 : x.main?.landing ? 3 : x.main ? 1 : 0);
  rows.sort((a, b) => tier(a) - tier(b) || (tier(a) === 2 ? place(b) - place(a) : tier(a) === 0 ? (b.status.since ?? 0) - (a.status.since ?? 0) : (b.main?.mid ?? 0) - (a.main?.mid ?? 0)));
  // A change ahead in the line lands no later than the one behind it, so one with no time of its own, or a later one, takes that time.
  let behind: OnItsWay | null = null;
  return rows.map((x) => {
    if (x.status.kind !== "line") return x;
    if (behind?.main && (!x.main || x.main.mid > behind.main.mid)) x = { ...x, main: behind.main, live: behind.live };
    return (behind = x);
  });
}

/** What a run is at, as someone away from it would say it: a fix is with its session again, and why. */
export function wayWords(run: Pick<ShippingRun, "waiting_on_session">, status: Pick<ChangeStatus, "state" | "kind">): { word: string; back: boolean } {
  const w = status.state.word;
  const why = /^Fixing (check|CI) failures$/.test(w) ? "CI failed" : w === "Fixing review findings" ? "Review found issues" : w === "Fix findings" ? "Something to fix" : null;
  // A step whose flow gave it no words of its own shows its name in the graph.
  if (w === "start") return { word: "Starting", back: false };
  if (/^Check, (Local )?CI and review$/.test(w)) return { word: "CI and review running", back: false };
  return why ? { word: `${why}, back with its session`, back: true } : { word: w, back: false };
}
