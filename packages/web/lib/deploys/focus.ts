// What a link into /deploys points at, and how the page opens for it. A chip
// clicked anywhere (a PR, a commit, a task, a session, a deploy) opens the
// page with that thing highlighted: on the target that has it, on its Ship
// run or its open pull request in Shipping, or on the deploy card (and its
// row) that carried it. The
// switch's view and Mine ride the same address (show=, mine=1), so a link
// opens the page as its sender saw it.
import type { QueueCommit, ShippingRun } from "@codecast/shared/contracts/deployTargets";
import type { DeployReach, ReachState } from "@codecast/shared/contracts/deployReach";
import { prNumberOf } from "@codecast/shared/changes";
import { deploysOf, type DeployTargetRow, type TeamDeployRow } from "./targets";
import { NO_BRANCH, VIEWS, type BoardRow, type BoardView, type Carried, type CarriedCommit, type OpenPr } from "./board";

export type DeployFocus =
  /** `repository`: whose number it is, where the link says. */
  | { kind: "pr"; pr: number; repository?: string }
  | { kind: "sha"; sha: string }
  | { kind: "task"; id: string }
  | { kind: "session"; id: string }
  | { kind: "branch"; name: string }
  | { kind: "deploy"; id: string };

/** Every kind of thing a link can point at, each read from the address param of its own name. One list, so the reader,
 *  the clear button and the page's remount key never disagree about what a link is made of. */
export const FOCUS_PARAMS = ["deploy", "pr", "sha", "task", "session", "branch"] as const satisfies ReadonlyArray<DeployFocus["kind"]>;

/** What makes an address a link that opens as it names: a thing to focus, the switch's view or Mine. An address that
 *  names none opens the view and Mine the viewer last chose (lib/rememberedFilters). A personal page's projects are
 *  remembered on their own (PERSONAL_PROJECTS_FILTER), so a team page's address never names them. */
export const LINK_PARAMS = [...FOCUS_PARAMS, "show", "mine"] as const;

/** Where the projects a viewer last turned on in their own workspace are remembered (lib/rememberedFilters' bag). */
export const PERSONAL_PROJECTS_FILTER = "deploys-projects";

type Params = { get(name: string): string | null };

/** What an address must name to open a target's page. One that names none of them is the page every change and target
 *  are on, `/changes` (changes.md CH13). */
const PAGE_PARAMS = [...FOCUS_PARAMS, "target", "team", "repo", "projects"] as const;
/** Where a `/deploys` address that names nothing goes: the changes page, as the track when it asked for that. Null for a target's page. */
export const everyChangeHref = (p: Params): string | null =>
  PAGE_PARAMS.some((k) => p.get(k) !== null) ? null : p.get("view") === "track" ? "/changes?view=track" : "/changes";

/**
 * The one thing a link names, read from its address: a PR, a commit, a task, a session, a branch, else a deploy. A link
 * from a run names its change and the deploy that took it or tried to: the change is what the page is about, and the
 * deploy only opens its card (the page reads `deploy=` for that on its own).
 */
export function focusOf(p: Params): DeployFocus | null {
  const pr = Number(p.get("pr")?.replace(/^#/, ""));
  const repository = p.get("repo")?.trim().toLowerCase();
  if (Number.isInteger(pr) && pr > 0) return { kind: "pr", pr, ...(repository?.includes("/") ? { repository } : {}) };
  const sha = p.get("sha")?.trim().toLowerCase();
  if (sha && /^[0-9a-f]{4,40}$/.test(sha)) return { kind: "sha", sha };
  const task = p.get("task")?.trim();
  if (task) return { kind: "task", id: task };
  const session = p.get("session")?.trim();
  if (session) return { kind: "session", id: session };
  const branch = p.get("branch")?.trim();
  if (branch) return { kind: "branch", name: branch };
  const deploy = p.get("deploy")?.trim();
  return deploy ? { kind: "deploy", id: deploy } : null;
}

/** Whether a pull request of `repository` can be the one a link names; a link that names no repository means any. */
export const inFocusRepository = (repository: string | null | undefined, f: DeployFocus): boolean =>
  f.kind !== "pr" || !f.repository || !repository || repository.toLowerCase() === f.repository;

/** The view each kind of link lists its thing in. */
const VIEW_OF_KIND: Record<DeployFocus["kind"], BoardView | null> = { pr: "prs", sha: "shas", task: "tasks", session: "sessions", branch: "branches", deploy: null };
/** The switch's names from before it was one view (`show=pr,sha`), each read as its view. */
const OLD_VIEW_WORDS: Record<string, BoardView> = { pr: "prs", sha: "shas", task: "tasks", session: "sessions", branch: "branches" };

/**
 * The view the switch opens at: the address's `show=` (an older link's list, `show=pr,sha`, opens at the first view it
 * names), else the view that lists what the link points at, else sessions.
 */
export function viewOf(p: Params, focus: DeployFocus | null): BoardView {
  for (const word of (p.get("show") ?? "").split(",").map((s) => s.trim())) {
    const v = (VIEWS as readonly string[]).includes(word) ? (word as BoardView) : OLD_VIEW_WORDS[word];
    if (v) return v;
  }
  return (focus && VIEW_OF_KIND[focus.kind]) || "sessions";
}

/** Whether the address turns Mine on: `mine=1`, or an older link's per-column `mine=coming,waiting`. */
export function mineOf(p: Params): boolean {
  const v = p.get("mine")?.trim();
  return !!v && v !== "0";
}

/** A session named by its conversation id or its short id (that id's first seven characters), in any case. */
const sameSessionId = (id: string | null | undefined, f: string) => {
  if (!id) return false;
  const a = id.toLowerCase();
  const b = f.toLowerCase();
  return a === b || (b.length >= 7 && a.startsWith(b));
};
const sameSession = (s: { conversation_id: string; short_id?: string | null } | null | undefined, id: string) =>
  !!s && (sameSessionId(s.conversation_id, id) || (!!s.short_id && s.short_id.toLowerCase() === id.toLowerCase()));

/** Whether a waiting commit is the thing the link names. */
export function commitMatches(c: Pick<QueueCommit, "sha" | "subject" | "tasks" | "session" | "branch">, f: DeployFocus | null): boolean {
  if (!f) return false;
  switch (f.kind) {
    case "pr": return prNumberOf(c.subject) === f.pr;
    case "sha": return c.sha.toLowerCase().startsWith(f.sha);
    case "task": return c.tasks.some((t) => t.short_id === f.id || t.task_id === f.id);
    case "session": return sameSession(c.session, f.id);
    case "branch": return c.branch === f.name;
    case "deploy": return false;
  }
}

/** Whether a Ship run on its way is the thing the link names: its task, its pull request, the session that pressed Ship or the one it ran in, or the branch it merged from. */
export function runMatches(r: Pick<ShippingRun, "task_short_id" | "task_id" | "pr" | "spawner_conversation_id" | "merge"> & { primary_conversation_id?: string | null }, f: DeployFocus | null): boolean {
  if (!f) return false;
  switch (f.kind) {
    case "task": return r.task_short_id === f.id || r.task_id === f.id;
    case "pr": return r.pr?.number === f.pr && inFocusRepository(r.pr.repository, f);
    case "session": return sameSessionId(r.spawner_conversation_id, f.id) || sameSessionId(r.primary_conversation_id, f.id);
    case "branch": return r.merge?.branch === f.name;
    default: return false;
  }
}

/** Whether an open pull request no run carries is the thing the link names: by its number, or by its branch. */
export function prMatches(pr: Pick<OpenPr, "number" | "head_ref"> & Partial<Pick<OpenPr, "repository">>, f: DeployFocus | null): boolean {
  if (!f) return false;
  if (f.kind === "pr") return pr.number === f.pr && inFocusRepository(pr.repository, f);
  return f.kind === "branch" && !!pr.head_ref && pr.head_ref === f.name;
}

/** Whether one commit a deploy card lists is the thing the link names. */
export function carriedMatches(c: CarriedCommit, f: DeployFocus | null): boolean {
  if (!f) return false;
  switch (f.kind) {
    case "pr": return c.pr === f.pr;
    case "sha": return c.sha.toLowerCase().startsWith(f.sha);
    case "task": return c.tasks.includes(f.id);
    case "session": return sameSessionId(c.session, f.id);
    case "branch": return c.branch === f.name;
    case "deploy": return false;
  }
}

/** Whether a row of a card's list holds the thing the link names: it is that thing, or one of its commits is. */
export function rowMatches(row: BoardRow, carried: Carried, f: DeployFocus | null): boolean {
  if (!f || f.kind === "deploy") return false;
  if (row.session && f.kind === "session" && sameSessionId(row.session, f.id)) return true;
  if (row.task && f.kind === "task" && row.task === f.id) return true;
  const holds = (c: CarriedCommit) =>
    row.session ? c.session === row.session
    : row.task ? c.tasks.includes(row.task)
    : row.shas ? row.shas.includes(c.sha)
    : row.sessions ? !!c.session && row.sessions.includes(c.session)
    : row.key === NO_BRANCH ? !c.branch
    : row.branch ? c.branch === row.branch
    // A PR row is keyed `#N`; a SHA row, and a PR row for a commit with no PR, by the commit's sha.
    : row.sha ? (row.key === row.sha ? c.sha === row.sha : c.pr === row.pr)
    : row.key === "loose" && !c.session;
  return carried.commits.some((c) => holds(c) && carriedMatches(c, f));
}

/** Whether a deploy is, or took out, the thing the link names. */
export function deployMatches(d: Pick<TeamDeployRow, "short_id" | "sha" | "commit_rows" | "tasks" | "sessions">, f: DeployFocus | null): boolean {
  if (!f) return false;
  const rows = d.commit_rows ?? [];
  switch (f.kind) {
    case "deploy": return d.short_id === f.id;
    case "pr": return rows.some((c) => prNumberOf(c.subject) === f.pr);
    case "sha": return (d.sha ?? "").toLowerCase().startsWith(f.sha) || rows.some((c) => c.sha.toLowerCase().startsWith(f.sha));
    case "task": return (d.tasks ?? []).some((t) => t.short_id === f.id) || rows.some((c) => c.tasks?.includes(f.id));
    case "session": return d.sessions.some((s) => sameSession(s, f.id)) || rows.some((c) => sameSessionId(c.conversation_id, f.id));
    // A deploy's record does not keep the branches its commits came from.
    case "branch": return false;
  }
}

/** The server's reach ref for a PR or commit link (`owner/repo#N`, `owner/repo@sha`); a task, session or deploy has none. */
export function focusRef(f: DeployFocus | null, repository: string | null): string | null {
  if (!f || !repository) return null;
  return f.kind === "pr" ? `${repository}#${f.pr}` : f.kind === "sha" ? `${repository}@${f.sha}` : null;
}

/**
 * Whether the target a link opens is settled, so the page can pin it and stop following live data: the thing waits
 * on a target, or it is a kind reach does not cover, or its reach is in hand. A PR or commit that waits nowhere is
 * only guessed from deploy records (which list a deploy's newest commits) until its reach arrives.
 */
export function focusSettled(targets: ReadonlyArray<DeployTargetRow>, f: DeployFocus | null, reach: DeployReach | null | undefined): boolean {
  if (!f) return false;
  if (f.kind !== "pr" && f.kind !== "sha") return true;
  return !!reach || targets.some((t) => t.queue.groups.some((g) => g.commits.some((c) => commitMatches(c, f))));
}

/**
 * The target a page opens: by id (a rail press, a pinned link), else by `owner/repo#name` (a link that names its
 * repository, so two repositories' same-named targets stay apart), else by bare name, else the first.
 */
export function pickTarget<T extends Pick<DeployTargetRow, "_id" | "name" | "repository">>(ordered: ReadonlyArray<T>, want: string | null): T | null {
  if (want) {
    const hit = ordered.find((t) => t._id === want) ?? ordered.find((t) => `${t.repository}#${t.name}` === want) ?? ordered.find((t) => t.name === want);
    if (hit) return hit;
  }
  return ordered[0] ?? null;
}

/** How an address names its target: with its repository when it names one. */
export const targetKey = (target: string | null | undefined, repository: string | null | undefined): string | null =>
  target ? (repository ? `${repository}#${target}` : target) : null;

/** A reach ref (`owner/repo#N`, `owner/repo@sha`) read back as the repository and the thing a Deploys link points at. */
export function focusOfRef(ref: string): { repository: string; focus: DeployFocus } | null {
  const pr = /^([^#@\s]+\/[^#@\s]+)#(\d+)$/.exec(ref);
  if (pr) return { repository: pr[1]!, focus: { kind: "pr", pr: Number(pr[2]) } };
  const sha = /^([^#@\s]+\/[^#@\s]+)@([0-9a-f]{4,40})$/i.exec(ref);
  return sha ? { repository: sha[1]!, focus: { kind: "sha", sha: sha[2]!.toLowerCase() } } : null;
}

/** A deploy a change's reach names (any target's), so a link that names only its repository finds its team. */
export function reachAnyDeploy(reach: DeployReach | null | undefined): string | null {
  for (const t of reach?.targets ?? []) { const d = t.deploy ?? t.now; if (d?.short_id) return d.short_id; }
  return null;
}

/** The repository a link means: the one it names, else the one every target of the team deploys. */
export function focusRepository(named: string | null | undefined, targets: ReadonlyArray<Pick<DeployTargetRow, "repository">>): string | null {
  if (named) return named;
  const repos = new Set(targets.map((t) => t.repository).filter(Boolean));
  return repos.size === 1 ? [...repos][0]! : null;
}

/** Which target a reader of a change wants first: one still taking it, then one it waits on, then where it went wrong, then where it is live. */
const REACH_ORDER: ReachState[] = ["going_out", "queued", "waiting", "failed", "rolled_back", "live"];

/**
 * The target to open for a link: the first, in page order, still waiting on the thing; else, for a PR or commit, the
 * one its reach puts first (the newest deploy breaks a tie); else the one whose deploy took it out most recently.
 */
export function focusTarget(targets: ReadonlyArray<DeployTargetRow>, deploys: ReadonlyArray<TeamDeployRow>, f: DeployFocus | null, reach?: DeployReach | null): DeployTargetRow | null {
  if (!f || f.kind === "deploy") return null;
  const waiting = targets.find((t) => t.queue.groups.some((g) => g.commits.some((c) => commitMatches(c, f))));
  if (waiting) return waiting;
  if (reach?.targets.length) {
    const ranked = reach.targets
      .map((r) => ({ r, t: targets.find((t) => t.name === r.target) }))
      .filter((x): x is { r: (typeof reach.targets)[number]; t: DeployTargetRow } => !!x.t)
      .sort((a, b) => REACH_ORDER.indexOf(a.r.state) - REACH_ORDER.indexOf(b.r.state) || (b.r.deploy?.at ?? 0) - (a.r.deploy?.at ?? 0));
    if (ranked[0]) return ranked[0].t;
  }
  let best: { t: DeployTargetRow; at: number } | null = null;
  for (const t of targets) {
    const d = deploysOf(t, deploys).find((x) => deployMatches(x, f));
    if (d && (!best || d.created_at > best.at)) best = { t, at: d.created_at };
  }
  return best?.t ?? null;
}

/** The deploy on one target that holds a PR or commit, by its reach; null when reach says none does. */
export function reachDeployOn(reach: DeployReach | null | undefined, target: string): { short_id: string; state: ReachState } | null {
  const r = reach?.targets.find((x) => x.target === target);
  return r?.deploy ? { short_id: r.deploy.short_id, state: r.state } : null;
}

/** How the page names the thing a link points at, in its own chip. */
export function focusWord(f: DeployFocus): string {
  switch (f.kind) {
    case "pr": return `#${f.pr}`;
    case "sha": return f.sha.slice(0, 7);
    case "branch": return f.name;
    default: return f.id;
  }
}

/** A link into /deploys at one thing, on a team and target when the caller knows them; `open` names a deploy whose card
 *  opens beside the change the link focuses. */
export function deploysFocusHref(o: { team?: string | null; repository?: string | null; target?: string | null; focus?: DeployFocus | null; open?: string | null; show?: BoardView | null; mine?: boolean }): string {
  const q = new URLSearchParams();
  if (o.team) q.set("team", o.team);
  if (o.repository) q.set("repo", o.repository);
  if (o.target) q.set("target", o.target);
  const f = o.focus;
  if (f) q.set(f.kind, f.kind === "pr" ? String(f.pr) : f.kind === "sha" ? f.sha : f.kind === "branch" ? f.name : f.id);
  if (o.open && f?.kind !== "deploy") q.set("deploy", o.open);
  if (o.show && o.show !== "sessions") q.set("show", o.show);
  if (o.mine) q.set("mine", "1");
  const s = q.toString();
  return `/deploys${s ? `?${s}` : ""}`;
}

/**
 * The Deploys page for a run's team, at the change the run sent (the commit it landed, else its session) on the target
 * its words name, with the deploy they name opened beside it ("web dp-12"). A per-target line ("backend: live in dp-12;
 * cli: waiting on main CI …") opens the target still waiting, never the first deploy it names, which is one already live.
 */
export function deploysHref(run: any, words?: string | null): string {
  const team = runTeam(run);
  const waiting = [...(words ?? "").matchAll(/(?:^|;\s*)([a-z][a-z0-9-]{0,31}):\s*([^;]*)/g)].find((m) => !/^live\b/.test(m[2]));
  if (waiting) return runDeploysHref(run, waiting[1], waiting[2].match(/\b(dp-\d+)\b/)?.[1]);
  // A stop's own words ("Deploy stuck: cli is not live with acbd8d2 … Live: backend dp-3302.") name the target it stopped
  // on before the ones already live.
  const stuck = words?.match(/\b([a-z][a-z0-9-]{0,31}) is not live\b/)?.[1];
  if (stuck) return deploysFocusHref({ team, target: stuck, focus: runFocus(run) });
  const named = words?.match(/(?:\b([a-z][a-z0-9-]{0,31}) )?\b(dp-\d+)/);
  // "going out in dp-13" names a deploy but not its target; the page finds that from the deploy.
  const target = named?.[1] && named[1] !== "in" ? named[1] : null;
  return runDeploysHref(run, target, named?.[2]);
}

/** The Deploys page at a run's change on one target, with a deploy that took it (or tried to) opened beside it; a run
 *  with no change to name focuses that deploy itself. */
export function runDeploysHref(run: any, target: string | null, deploy?: string | null): string {
  const change = runFocus(run);
  return deploysFocusHref({ team: runTeam(run), target, focus: change ?? (deploy ? { kind: "deploy", id: deploy } : null), open: deploy });
}

/** The team a run belongs to (its workspace `team:<id>`), null for a personal one. */
export function runTeam(run: { workspace?: unknown } | null | undefined): string | null {
  return typeof run?.workspace === "string" && run.workspace.startsWith("team:") ? run.workspace.slice(5) : null;
}

/** What a run's change is on the Deploys page: the commit it landed on main, else the session that started it. */
export function runFocus(run: any): DeployFocus | null {
  const sha = run?.merge?.sha;
  if (typeof sha === "string" && sha) return { kind: "sha", sha: sha.toLowerCase() };
  return run?.spawner_conversation_id ? { kind: "session", id: String(run.spawner_conversation_id) } : null;
}
