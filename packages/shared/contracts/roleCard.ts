import { neutralizeFrameTags, restoreFrameTags } from "./frameTags";
import { escapeTagAttr, stripInjectionNoise, unescapeTagAttr } from "./machineMessages";
import type { AreaChange } from "./orgAreas";

// Who a role is, as its trigger run reminds it (org-staffing.md S25): read
// fresh at firing, so a run never works from a stale idea of its area.
export interface RoleCard {
  handle: string;
  name: string;
  /** A person's name, or "@handle" of the role it reports to. */
  reports_to: string;
  /** What it looks after, by title; empty when the role names no scope. */
  scope: string[];
  charter?: string;
  /** What to know of its brief when that is limited to its owner; absent otherwise. */
  brief?: string;
  /** The goals written on the projects it looks after. */
  goals: string[];
  /** The initiatives its work feeds (the ones it owns, and the ones its
   *  projects carry), each with its metric read against the target and the
   *  chain up to the top level goal, so the role knows what its area serves. */
  initiatives?: RoleCardInitiative[];
  /** The people who report to it (org-people.md P2), each with what waits
   *  on them in its area. Only what the role can already read. */
  people?: RoleCardPerson[];
}
/** One person reporting to a role: their short line (personShortLine) and
 *  what waits on them in the role's area, in words ("2 decisions waiting over a day"). */
export interface RoleCardPerson {
  line: string;
  waits: string[];
}
const PERSON_WAITS = " · waits on them: ";
/** "Dana @dana · Designer · onboarding · waits on them: 1 decision waiting over a day, 3 open tasks" */
export function roleCardPersonLine(p: RoleCardPerson): string {
  return `${p.line}${p.waits.length ? `${PERSON_WAITS}${p.waits.join(", ")}` : ""}`;
}
export function parseRoleCardPersonLine(line: string): RoleCardPerson {
  const at = line.lastIndexOf(PERSON_WAITS);
  return at < 0 ? { line, waits: [] } : { line: line.slice(0, at), waits: line.slice(at + PERSON_WAITS.length).split(", ") };
}
export interface RoleCardInitiative {
  short_id: string;
  title: string;
  /** Each metric as one line: "Weekly active teams: 412 of 1,000, behind (3 days ago)". */
  metrics: string[];
  /** The goals above it, nearest first, by title. */
  chain: string[];
}
/** "Serves: Win the private network (in-4), under Reach 1k teams; Weekly active teams: 412 of 1,000, behind (3 days ago)" */
export function roleCardInitiativeLine(i: RoleCardInitiative): string {
  return `${i.title} (${i.short_id})${i.chain.length ? `, under ${i.chain.join(", under ")}` : ""}${i.metrics.length ? `; ${i.metrics.join("; ")}` : ""}`;
}
/** The card's body as labelled lines, the one wording a wake frame and a
 *  session's org context (`cast org where`) both print. */
export function roleCardLines(r: RoleCard): string[] {
  return [
    r.scope.length ? `Looks after: ${r.scope.join(", ")}` : "Looks after no area of its own: it runs its routine and answers what it is asked.",
    r.charter ? `Charter: ${r.charter}` : "",
    r.brief ? `Brief: ${r.brief}` : "",
    r.goals.length ? `Goals: ${r.goals.join("; ")}` : "",
    ...(r.initiatives ?? []).map((i) => `Serves: ${roleCardInitiativeLine(i)}`),
    ...(r.people ?? []).map((p) => `Reports to it: ${roleCardPersonLine(p)}`),
  ].filter(Boolean);
}
export function parseRoleCardInitiativeLine(line: string): RoleCardInitiative {
  const [head, ...metrics] = line.split("; ");
  const m = head.match(/^(.*?) \((in-\d+)\)(?:, under (.*))?$/);
  return m
    ? { title: m[1], short_id: m[2], chain: m[3] ? m[3].split(", under ") : [], metrics }
    : { title: head, short_id: "", chain: [], metrics };
}

// The frame a `cast trigger` run arrives in, role card included: its types, its
// one writer and its one reader. machineMessages.ts re-exports all of it. The
// two modules import each other, so nothing here may call one of its functions
// while the module loads.

// A session that waits, as the trigger that fired for it names it
// (org-staffing.md S28): the facts at the moment it fired. `role` is set when
// the waiting session is a role's own standing session, which speaks as the
// role.
export interface WaitingSession {
  short_id: string;
  title: string;
  /** Why it waits: a needs-input kind, or "blocked" when it declared so. */
  why: string;
  /** When the wait began (ms). */
  since: number;
  role?: string;
  /** The decision it posted (sd-N), when that is what it waits on. */
  decision?: string;
  /** The lead the session reports to, when the wake reaches another role
   *  because that lead wrote nothing on the decision for an hour
   *  (sessionDecisions.rehearSilent). */
  silent_lead?: string;
  /** The first line of its pinned state, or the decision's question. */
  state: string;
}

export interface ScheduledTaskFrame {
  title: string;
  task_id?: string;
  /** The trigger's short id (tr-42), so the block links what fired it. */
  trigger?: string;
  /** The event that fired it; absent on a scheduled or manual run. */
  event?: string;
  /** What a person focused this run on (orgReview.ts ORG_REVIEW_FOCUSES), as
   *  the run line says it; absent on the routine's own run. */
  focus?: string;
  waiting?: WaitingSession | null;
  /** A change in the company that lasted (org-staffing.md S29), when the
   *  area watch fired the Head of People's trigger for it. */
  change?: AreaChange | null;
  /** Spawned workers that settled, reported to the session they nest under
   *  (workerSettle.ts). `why` is what each settled on: done, blocked,
   *  stopped, permission_blocked or ended. */
  workers?: WaitingSession[];
  role?: RoleCard | null;
  /** The trigger's prompt, and whatever the writer appended for the agent. */
  body: string;
}

const tagAttrs = (pairs: Array<[string, string | undefined]>) =>
  pairs.filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}="${escapeTagAttr(v!)}"`).join(" ");
const tagAttr = (head: string, k: string) => {
  const a = head.match(new RegExp(`(?:^|\\s)${k}="([^"]*)"`));
  return a ? unescapeTagAttr(a[1]) : "";
};

// A prompt, a state or a card is text somebody wrote. The fences in a body are codecast's own (precheckMessageBlock) and stay.
const foreign = (text: string) => neutralizeFrameTags(text, ["untrusted"]);

/** The one writer of the frame a trigger run arrives in. */
export function formatScheduledTask(f: ScheduledTaskFrame): string {
  const head = tagAttrs([["title", f.title], ["task-id", f.task_id], ["trigger", f.trigger], ["event", f.event], ["focus", f.focus]]);
  const w = f.waiting;
  const waiting = w
    ? `\n<waiting-session ${tagAttrs([["id", w.short_id], ["title", w.title], ["why", w.why], ["since", String(w.since)], ["role", w.role], ["decision", w.decision], ["silent-lead", w.silent_lead]])}>${foreign(w.state.trim())}</waiting-session>\n\n`
    : "";
  const c = f.change;
  const change = c
    ? `\n<area-change ${tagAttrs(c.kind === "status"
        ? [["kind", c.kind], ["role", c.role_handle], ["name", c.role_name], ["from", c.from ?? undefined], ["to", c.to], ["since", String(c.since)]]
        : c.kind === "unowned_project"
          ? [["kind", c.kind], ["project", c.project_id], ["title", c.project_title], ["since", String(c.since)]]
          : [["kind", c.kind], ["record", c.record], ["title", c.record_title], ["since", String(c.since)]])}>${foreign(c.line.trim())}</area-change>\n\n`
    : "";
  const workers = f.workers?.length
    ? `\n${f.workers.map((w) => `<worker-report ${tagAttrs([["id", w.short_id], ["title", w.title], ["why", w.why], ["since", String(w.since)]])}>${foreign(w.state.trim())}</worker-report>`).join("\n")}\n\n`
    : "";
  const r = f.role;
  const roleLines = r ? foreign(roleCardLines(r).join("\n")) : "";
  const role = r ? `\n<role-card ${tagAttrs([["handle", r.handle], ["name", r.name], ["reports-to", r.reports_to]])}>${roleLines}</role-card>\n` : "";
  return `<scheduled-task ${head}>${role}${waiting}${change}${workers}${foreign(f.body)}</scheduled-task>`;
}

/** What a spawned worker settled on, in the reader's words (a `<worker-report>` why). */
export const WORKER_SETTLE_WORDS: Record<string, string> = {
  done: "finished",
  blocked: "is blocked",
  stopped: "has stopped",
  permission_blocked: "waits on a permission",
  ended: "ended its turn",
  not_started: "could not start",
  dialog: "shows a dialog only a person can answer",
};

/** Whether a worker's report is routine. One that is blocked, has stopped or
 *  waits on a permission stays in front of the person, whatever its parent says. */
export const isQuietWorkerSettle = (why: string): boolean => why === "done" || why === "ended";

/** The one reader. Tolerates a missing closing tag: a preview slice can cut the body. */
export function parseScheduledTask(rawContent: string | null | undefined): ScheduledTaskFrame | null {
  if (!rawContent) return null;
  const m = stripInjectionNoise(rawContent).match(/^<scheduled-task((?:\s+[a-z-]+="[^"]*")*)\s*>([\s\S]*?)(?:<\/scheduled-task>|$)/);
  if (!m) return null;
  let body = m[2];
  let role: RoleCard | null = null;
  const rc = body.match(/^\s*<role-card((?:\s+[a-z-]+="[^"]*")*)\s*>([\s\S]*?)<\/role-card>\s*/);
  if (rc) {
    body = body.slice(rc[0].length);
    const card = restoreFrameTags(rc[2]);
    const line = (label: string) => card.split("\n").find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2) ?? "";
    const scope = line("Looks after");
    role = {
      handle: tagAttr(rc[1], "handle"),
      name: tagAttr(rc[1], "name"),
      reports_to: tagAttr(rc[1], "reports-to"),
      scope: scope ? scope.split(", ") : [],
      ...(line("Charter") ? { charter: line("Charter") } : {}),
      ...(line("Brief") ? { brief: line("Brief") } : {}),
      goals: line("Goals") ? line("Goals").split("; ") : [],
    };
    const serves = card.split("\n").filter((l) => l.startsWith("Serves: ")).map((l) => parseRoleCardInitiativeLine(l.slice("Serves: ".length)));
    if (serves.length) role.initiatives = serves;
    const people = card.split("\n").filter((l) => l.startsWith("Reports to it: ")).map((l) => parseRoleCardPersonLine(l.slice("Reports to it: ".length)));
    if (people.length) role.people = people;
  }
  let waiting: WaitingSession | null = null;
  const w = body.match(/^\s*<waiting-session((?:\s+[a-z-]+="[^"]*")*)\s*>([\s\S]*?)<\/waiting-session>\s*/);
  if (w) {
    body = body.slice(w[0].length);
    waiting = {
      short_id: tagAttr(w[1], "id"),
      title: tagAttr(w[1], "title"),
      why: tagAttr(w[1], "why"),
      since: Number(tagAttr(w[1], "since")) || 0,
      ...(tagAttr(w[1], "role") ? { role: tagAttr(w[1], "role") } : {}),
      ...(tagAttr(w[1], "decision") ? { decision: tagAttr(w[1], "decision") } : {}),
      ...(tagAttr(w[1], "silent-lead") ? { silent_lead: tagAttr(w[1], "silent-lead") } : {}),
      state: restoreFrameTags(w[2].trim()),
    };
  }
  let change: AreaChange | null = null;
  const ch = body.match(/^\s*<area-change((?:\s+[a-z-]+="[^"]*")*)\s*>([\s\S]*?)<\/area-change>\s*/);
  if (ch) {
    body = body.slice(ch[0].length);
    const at = (k: string) => tagAttr(ch[1], k);
    const since = Number(at("since")) || 0;
    const kind = at("kind");
    change = kind === "unowned_project"
      ? { kind: "unowned_project", project_id: at("project"), project_title: at("title"), since, line: restoreFrameTags(ch[2].trim()) }
      : kind === "plan_without_project" || kind === "project_without_goal"
      ? { kind, record: at("record"), record_title: at("title"), since, line: restoreFrameTags(ch[2].trim()) }
      : { kind: "status", role_handle: at("role"), role_name: at("name"), from: (at("from") || null) as Extract<AreaChange, { kind: "status" }>["from"], to: at("to") as Extract<AreaChange, { kind: "status" }>["to"], since, line: restoreFrameTags(ch[2].trim()) };
  }
  const workers: WaitingSession[] = [];
  for (let wr; (wr = body.match(/^\s*<worker-report((?:\s+[a-z-]+="[^"]*")*)\s*>([\s\S]*?)<\/worker-report>\s*/));) {
    body = body.slice(wr[0].length);
    workers.push({ short_id: tagAttr(wr[1], "id"), title: tagAttr(wr[1], "title"), why: tagAttr(wr[1], "why"), since: Number(tagAttr(wr[1], "since")) || 0, state: restoreFrameTags(wr[2].trim()) });
  }
  return {
    title: tagAttr(m[1], "title"),
    ...(tagAttr(m[1], "task-id") ? { task_id: tagAttr(m[1], "task-id") } : {}),
    ...(tagAttr(m[1], "trigger") ? { trigger: tagAttr(m[1], "trigger") } : {}),
    ...(tagAttr(m[1], "event") ? { event: tagAttr(m[1], "event") } : {}),
    ...(tagAttr(m[1], "focus") ? { focus: tagAttr(m[1], "focus") } : {}),
    waiting,
    ...(change ? { change } : {}),
    ...(workers.length ? { workers } : {}),
    role,
    body: restoreFrameTags(body.trim()),
  };
}
