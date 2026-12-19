// `cast priorities`: what each person is driving at (shared/contracts/priorities.ts),
// inferred by a pass over their own sessions, and the person's own controls:
// rank; a title; set aside, done, restore and merge; moving a session or saying
// it is not part of one; and corrections the pass reads. Their call always wins
// over the pass.

import type { Command } from "commander";
import { apiPost, type PublishDeps } from "./castApi.js";
import { commandGroup } from "./commandGroupLookup.js";
import { ago, sparkline } from "./externalDataCli.js";
import { GOAL_BRIEF_MAX, MILESTONES_GONE, PROGRESS_BASIS_MAX, PROGRESS_CONFIDENCES, isCriticalTask, type PriorityCorrection, type PriorityDetail, type PriorityHistory, type PriorityItem, type PriorityList, type PriorityNoteOut, type PriorityRow, type PrioritySpend } from "@codecast/shared/contracts/priorities";

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** Under this the pass is on time and `ls` says nothing: it runs once a day, so a day's lag plus its run is normal. */
const BEHIND_SHOWN_MS = 26 * 3_600_000;

/** "Behind by 30h" once the pass lags more than a day and two hours, else null. */
export function behindLine(ms: number | null | undefined): string | null {
  return ms != null && ms > BEHIND_SHOWN_MS ? `Behind by ${Math.floor(ms / 3_600_000)}h: the pass has not caught up with your newest work.` : null;
}

/** When a pass runs, said plainly: "now", "in 40m", "in 2h". */
export function whenLabel(at: number | null | undefined, now = Date.now()): string {
  if (at == null) return "after your next pin, answer or task close";
  const ms = at - now;
  if (ms <= 60_000) return "now";
  return ms < 3_600_000 ? `in ${Math.ceil(ms / 60_000)}m` : `in ${Math.round(ms / 3_600_000)}h`;
}

/** A move's or correction's priority: "pri-3", or "pri-3/s2", which named a milestone before milestones went and now names its priority. */
export function priorityTarget(raw: string): string {
  const [id, key, ...rest] = raw.split("/");
  if (rest.length || (key !== undefined && !/^s\d+$/i.test(key.trim()))) fail(`"${raw}" is not a priority id (pri-N, like pri-3)`);
  return priorityId(id);
}

/** "pri-3", "PRI-3" or "3". */
export function priorityId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (/^\d+$/.test(id)) return `pri-${id}`;
  if (!/^pri-\d+$/.test(id)) fail(`"${raw}" is not a priority id (pri-N, like pri-3)`);
  return id;
}

/** A snooze's end, or a check's time: a span ahead of now (40m, 12h, 2d, 1w) or a date (2026-12-20, read as that day's start). */
export function parseSnoozeUntil(text: string, now: number = Date.now()): number {
  const t = text.trim();
  const span = /^(\d+)\s*(m|h|d|w)$/.exec(t);
  if (span) return now + Number(span[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[span[2] as "m" | "h" | "d" | "w"];
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    const [y, m, d] = t.split("-").map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  const at = Date.parse(t);
  if (/^\d{4}-\d{2}-\d{2}T/.test(t) && Number.isFinite(at)) return at;
  throw new Error(`"${text}" is neither a span ahead (40m, 12h, 2d, 1w) nor a date (2026-12-20)`);
}

/** When a priority was done (`done --at`): a date (2026-12-20, read as that day's start) or a date and time. */
export function parseDoneAt(text: string): number {
  const t = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    const [y, m, d] = t.split("-").map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  const at = Date.parse(t);
  if (/^\d{4}-\d{2}-\d{2}T/.test(t) && Number.isFinite(at)) return at;
  throw new Error(`"${text}" is not a date (2026-12-20, or 2026-12-20T15:00)`);
}

// "settle" is the server's own note: its work stopping, or a restore or merge.
const NOTE_FROM: Record<PriorityNoteOut["source_kind"], string> = { session: "session", listener: "call", settle: "codecast" };

/** One note: when, where it came from (the session, or the call line), its words, and the line it was stamped with. */
export function formatNote(n: PriorityNoteOut, now = Date.now()): string[] {
  const from = n.source_kind === "session" ? `${NOTE_FROM.session} ${n.source_session ?? "?"}` : n.source_kind === "listener" && n.source_line ? `call ${n.source_line}` : NOTE_FROM[n.source_kind];
  const out = [`  ${ago(n.created_at, now)}  ${from}${n.wake ? " · woke it" : ""}: ${n.text}`];
  if (n.source_kind === "session" && n.source_line) out.push(`      from "${clip(n.source_line, 160)}"`);
  return out;
}

const STATUS_WORD: Record<string, string> = { active: "active", evaluating: "evaluating", done: "done", quiet: "quiet", set_aside: "stashed", merged: "merged" };
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const day = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
/** When an evaluating priority's next check is: "check in 2d", "check in 40m", "check due", or "no check set". */
export function checkWord(checkAt: number | null | undefined, now: number): string {
  if (checkAt == null) return "no check set";
  const ms = checkAt - now;
  if (ms <= 0) return "check due";
  return `check in ${ms < 3_600_000 ? `${Math.ceil(ms / 60_000)}m` : ms < 36 * 3_600_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`}`;
}

/** What a priority's status says: closed (✕) or done (✓) with its day, sleeping until when, evaluating with its next check, else its status. */
function statusWord(r: Pick<PriorityRow, "status" | "done_at" | "abandoned" | "snoozed_until" | "check_at">, now: number): string {
  if (r.status === "done" && r.done_at) return `${r.abandoned ? "✕ closed" : "✓ done"} ${day(r.done_at)}`;
  if (r.status === "evaluating") return `evaluating, ${checkWord(r.check_at, now)}`;
  if (r.status === "active" && r.snoozed_until && r.snoozed_until > now) return `sleeps to ${day(r.snoozed_until)}`;
  return STATUS_WORD[r.status] ?? r.status;
}

/** Its session's progress estimate in a word: "45%", "~45%" when it is unsure of it. */
export const progressWord = (p: NonNullable<PriorityRow["progress"]>): string => `${p.confidence === "low" ? "~" : ""}${p.pct}%`;

/**
 * `show`'s progress: the current estimate with what it moved from (the one
 * before it, or the goal change it was the first estimate against) and its
 * basis; after a goal change no estimate followed, that it was reset; and, to
 * a priority's own session with a done condition and no estimate, how to set one.
 */
function progressLines(p: PriorityDetail, now: number): string[] {
  const history = p.progress_history ?? [];
  const last = history.at(-1);
  const before = history.at(-2);
  const how = `cast priorities set ${p.short_id} --progress <0-100> --confidence low|medium|high --basis "<done; left>"`;
  if (p.progress) {
    const from = before?.kind === "estimate" ? ` · was ${before.pct}% ${ago(before.at, now)}` : before?.kind === "goal" ? ` · first against the goal set ${ago(before.at, now)}` : "";
    return [`Progress: ${p.progress.pct}% (${p.progress.confidence} confidence) · ${ago(p.progress.at, now)}${from}`, `  ${p.progress.basis}`];
  }
  if (last?.kind === "goal" && history.some((e) => e.kind === "estimate")) return [`Progress: reset by the goal change ${ago(last.at, now)}; not estimated against it (${how})`];
  if (p.priority_session !== undefined && p.done_when) return [`Progress: not estimated (${how})`];
  return [];
}

/** One line per priority: rank, id, title, progress (when any row has an estimate), critical path, status, last active. */
export function formatPriorityLines(rows: PriorityRow[], now = Date.now()): string[] {
  const titleWidth = Math.min(48, Math.max(0, ...rows.map((r) => r.title.length)));
  const idWidth = Math.max(0, ...rows.map((r) => r.short_id.length));
  const anyProgress = rows.some((r) => r.progress);
  return rows.map((r) => {
    const status = statusWord(r, now);
    return [
      (r.rank != null && r.status === "active" ? `#${r.rank}` : "-").padStart(3),
      r.short_id.padEnd(idWidth),
      clip(r.title, titleWidth).padEnd(titleWidth),
      ...(anyProgress ? [(r.progress ? progressWord(r.progress) : "").padStart(4)] : []),
      `critical ${r.counts.critical_done}/${r.counts.critical_total}`.padEnd(13),
      status.padEnd(15),
      ago(r.last_active_at, now),
      r.mine ? "" : ` · ${r.owner || "teammate"}`,
    ].join("  ").trimEnd();
  });
}

const STATE_WORD: Record<PriorityItem["state"], string> = { needs_you: "needs you", working: "working", idle: "idle", delivered: "delivered", unstarted: "unstarted", done: "done" };

/** An item on the critical path: a critical task, or a session standing for one. */
export function itemCritical(item: PriorityItem): boolean {
  if (item.kind === "task") return item.critical;
  return item.kind === "session" && !!item.task && isCriticalTask({ priority: item.task_priority ?? "", status: item.task_status ?? "" });
}

/** What follows an item's title: the task or plan a session stands for, a plan's progress, and the critical mark. */
function itemNotes(item: PriorityItem): string[] {
  const notes: string[] = [];
  if (item.kind === "session" && item.task) notes.push(`for ${item.task}`);
  if (item.kind === "session" && item.plan) notes.push(`for ${item.plan}`);
  if (item.kind === "plan") notes.push(`${item.done}/${item.total} tasks`);
  if (itemCritical(item)) notes.push("critical");
  return notes;
}

/** One priority: its line of facts, its summary, and its items best first, done ones last, each with its title. */
const usd = (n: number) => `$${n.toFixed(2)}`;

/** Its session (with its workers) in all; all the person's priority sessions today. */
export function formatSpend(s: PrioritySpend): string {
  return `Spend: ${usd(s.session_total_usd)} in all · your priority sessions today ${usd(s.today_usd)}`;
}

export function formatPriorityDetail(p: PriorityDetail, now = Date.now()): string[] {
  const facts = [
    statusWord(p, now),
    // A teammate's rank carries no source (rank_source null): the number alone.
    p.rank != null && p.status === "active" ? `#${p.rank}${p.rank_source === "person" ? " (you placed it)" : p.rank_source ? " (ranked by AI)" : ""}` : null,
    `critical ${p.counts.critical_done}/${p.counts.critical_total}`,
    p.counts.in_flight != null ? `${p.counts.in_flight} in flight` : null,
    p.serves ? `serves ${p.serves}` : null,
    p.session_count ? `${p.session_count}${p.session_count_more ? "+" : ""} session${p.session_count === 1 && !p.session_count_more ? "" : "s"}` : null,
    `last active ${ago(p.last_active_at, now)}`,
    p.mine ? null : p.owner,
  ].filter(Boolean);
  const out = [`${p.short_id}  ${p.title}`, facts.join(" · ")];
  if (p.summary) out.push(p.summary);
  // The server sends items best first (needs you, working, idle, unstarted, done).
  out.push("");
  if (!p.items.length) out.push("Nothing on it yet.");
  const stateWidth = Math.max(0, ...p.items.map((i) => STATE_WORD[i.state].length));
  const kindWidth = Math.max(0, ...p.items.map((i) => i.kind.length));
  const idWidth = Math.max(0, ...p.items.map((i) => i.short_id.length));
  for (const i of p.items) {
    const notes = itemNotes(i);
    out.push(`  ${STATE_WORD[i.state].padEnd(stateWidth)}  ${i.kind.padEnd(kindWidth)}  ${i.short_id.padEnd(idWidth)}  ${i.title}${notes.length ? `  ${notes.join(" · ")}` : ""}`);
  }
  if (p.items_partial || p.items_cut) out.push("  Some of its tasks and plans are not listed.");
  if (p.corrections?.length) {
    out.push("", "Corrections");
    for (const c of p.corrections) out.push(`  ${c.status === "pending" ? "pending" : "applied"}  ${c.text}  ${c._id}`);
  }
  // Priority sessions: only its owner, in the rollout, is sent these.
  if (p.priority_session !== undefined) {
    const s = p.priority_session;
    out.push("", `Session: ${s ? `${s.short_id} ${s.state}${s.host_offline ? " · host offline" : ""}` : "none yet"}`);
  }
  if (p.spend) out.push(formatSpend(p.spend));
  if (p.goal_brief) out.push(`Goal: ${p.goal_brief}`);
  if (p.done_when) out.push(`Done when: ${p.done_when}`);
  out.push(...progressLines(p, now));
  if (p.notes_since) {
    out.push("", p.notes_since.length ? "Notes since you last looked" : "No notes since you last looked.");
    for (const n of p.notes_since) out.push(...formatNote(n, now));
    if (p.notes_more) out.push(`  ${p.notes_more} more: show it again to read them`);
  }
  return out;
}

/**
 * One line per lane: id, title, its owner (a teammate's lane), a sparkline and
 * the total typed; a lane whose read was cut marks its total with "+".
 */
export function formatHistory(res: PriorityHistory): string[] {
  if (!res.lanes.length) return [`Nothing typed in the last ${res.days.length} days.`];
  const keyWidth = Math.max(0, ...res.lanes.map((l) => (l.key === "unassigned" ? 0 : l.key.length)));
  const titleWidth = Math.min(40, Math.max(0, ...res.lanes.map((l) => l.title.length)));
  const ownerWidth = Math.max(0, ...res.lanes.map((l) => l.owner?.length ?? 0));
  const ownerCol = (owner: string | undefined) => (ownerWidth ? `  ${(owner ?? "").padEnd(ownerWidth)}` : "");
  const head = `${"".padEnd(keyWidth)}  ${"".padEnd(titleWidth)}${ownerCol(undefined)}  ${res.days[0]?.slice(5) ?? ""} → ${res.days.at(-1)?.slice(5) ?? ""}`;
  return [
    head,
    ...res.lanes.map((l) => {
      return `${(l.key === "unassigned" ? "" : l.key).padEnd(keyWidth)}  ${clip(l.title, titleWidth).padEnd(titleWidth)}${ownerCol(l.owner)}  ${sparkline(l.counts).padEnd(res.days.length)}  ${l.total}${l.truncated ? "+" : ""} typed`;
    }),
  ];
}

/** The workspace a verb reads: --team, else the calling session's own (a ~/.claude session reads personal), else the active team. */
async function scope(deps: PublishDeps, team: string | undefined, session: string | undefined): Promise<{ team_id?: string; personal?: boolean }> {
  const { loadWorkspaceRoster, resolveWorkspaceForRead, sessionTeamStamp } = await import("./resolveWorkspace.js");
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  const stamp = team ? null : await sessionTeamStamp((route, body) => apiPost(deps, route, body, { read: true, exitOnError: false }), session);
  try {
    const ws = resolveWorkspaceForRead(roster, team, stamp);
    return ws.kind === "team" ? { team_id: ws.teamId } : { personal: true };
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** A create's named workspace, as `cast task create --team` sends it. */
async function teamScope(deps: PublishDeps, team: string): Promise<{ workspace: "team"; team_id: string } | { workspace: "personal" }> {
  const { loadWorkspaceRoster, resolveWorkspaceForWrite, workspaceScope } = await import("./resolveWorkspace.js");
  const roster = await loadWorkspaceRoster(async () => await apiPost(deps, "/cli/teams", {}, { read: true }));
  try {
    return workspaceScope(resolveWorkspaceForWrite(roster, team));
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

/** A call as `cast calls` names it (cl-42, its id, or a unique prefix of one), as task and plan create resolve it. */
async function callId(deps: PublishDeps, ref: string): Promise<string> {
  const { findCallIdIn } = await import("./callFind.js");
  return findCallIdIn((urlPath, body) => apiPost(deps, urlPath, body, { read: true }), ref).catch((err: Error) => fail(err.message));
}

const TEAM_HELP = "Which workspace (default: this session's own, else your active team, as the app shows)";

/** The deps `cast priorities` reads: the group's, whose `flow.callingSession` names the calling session only from exact evidence. */
type PrioritiesDeps = PublishDeps & { flow?: { callingSession: () => string | undefined } };

export function registerPrioritiesCommand(program: Command, deps: PrioritiesDeps): void {
  // The calling session from exact evidence only (env, process tree), never
  // detectCurrentSessionId's "most recently written session file" guess: a note
  // or a done stamped with the wrong session puts words in the wrong mouth.
  const exactSession = (): string | undefined => deps.flow?.callingSession() || undefined;
  // The calling session for a write any caller may make: the server stamps the priority's own session's writes (written_at, a done "by session").
  const calledFrom = (): { conversation_id?: string } => ((id) => (id ? { conversation_id: id } : {}))(exactSession());
  const pri = program.command("priorities").description(commandGroup("priorities").description);

  pri
    .command("ls", { isDefault: true })
    .description("Priorities in rank order, one line each, then the evaluating ones; open only unless --all")
    .option("--all", "Include done, quiet and set-aside ones")
    .option("--team <name|id|personal>", TEAM_HELP)
    .option("--json", "As JSON")
    // The default command: an unknown verb lands here as words, and must not silently list.
    .argument("[words...]")
    .action(async (words: string[], options: { all?: boolean; team?: string; json?: boolean }) => {
      if (words.length) fail(`"${words[0]}" is not a priorities command${words[0] === "milestone" ? `: ${MILESTONES_GONE}` : ""} (cast priorities --help lists them)`);
      const res = await apiPost(deps, "/cli/priorities/list", { ...(options.all ? { all: true } : { open: true }), ...(await scope(deps, options.team, exactSession())) }, { read: true });
      const list = res as PriorityList;
      const rows: PriorityRow[] = list.priorities ?? [];
      if (options.json) return console.log(JSON.stringify(rows, null, 2));
      // No pass has settled here yet: say when the first one runs.
      if (!rows.length && list.behind_by_ms == null) return console.log(`No priorities yet — the first pass runs ${whenLabel(list.next_pass_at)}.`);
      const behind = behindLine(list.behind_by_ms);
      if (behind) console.log(behind);
      if (!rows.length) return console.log(options.all ? "No priorities here." : "No active priorities. cast priorities ls --all shows the rest.");
      // Without --all: the ranked active ones, then the evaluating ones in their own group.
      const evaluating = options.all ? [] : rows.filter((r) => r.status === "evaluating");
      for (const line of formatPriorityLines(rows.filter((r) => !evaluating.includes(r)))) console.log(line);
      if (evaluating.length) {
        console.log("");
        console.log("Evaluating");
        for (const line of formatPriorityLines(evaluating)) console.log(line);
      }
      if (res.own_truncated) console.log("Your priorities past the most recently active ones are not listed.");
      if (res.teammates_truncated) console.log("Teammates' priorities past the most recently active ones are not listed.");
    });

  pri
    .command("create <title...>")
    .description("Create an active priority, last in its owner's order; the pass ranks and maps it from then on")
    .option("--summary <text>", "What it is driving at, in a sentence")
    .option("--owner <@handle>", "Whose priority it is: a member of the team (default: yours)")
    .option("--from-call <call>", "The call it was pulled from (cl-42, from `cast calls`); whoever can read the call can read it")
    .option("--team <name|id|personal>", "Which workspace to file it in (default: as cast task create files: the session's team, else the directory's mapping)")
    .option("--json", "The new priority as JSON")
    .action(async (words: string[], options: { summary?: string; owner?: string; fromCall?: string; team?: string; json?: boolean }) => {
      const sessionId = deps.detectCurrentSessionId();
      const body = {
        title: words.join(" "),
        ...(options.summary ? { summary: options.summary } : {}),
        ...(options.owner ? { owner: options.owner } : {}),
        ...(options.fromCall?.trim() ? { from_call: await callId(deps, options.fromCall.trim()) } : {}),
        // The workspace a task filed here lands in (tasks.create, createWorkContext), so `--under` the new priority needs no --team.
        ...(options.team ? await teamScope(deps, options.team) : {}),
        ...(sessionId ? { conversation_id: sessionId } : {}),
        project_path: process.env.CODECAST_CWD || process.cwd(),
      };
      const res: { short_id: string; title: string } = await apiPost(deps, "/cli/priorities/create", body);
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      console.log(`ok Created ${res.short_id}: ${res.title}`);
    });

  pri
    .command("show <id>")
    .description("One priority: its sessions, tasks and plans, best first, with its critical tasks (high and urgent) marked")
    .option("--json", "As JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const short_id = priorityId(id);
      const res = await apiPost(deps, "/cli/priorities/show", { short_id }, { read: true });
      // Read from the priority's own session, the notes it was shown are read: the next show lists only later ones (the server ignores any other session).
      // Best effort: a refused mark (another person driving the turn, a server hiccup) never stops the read printing.
      const shown: PriorityNoteOut[] = res.notes_since ?? [];
      const session = exactSession();
      if (shown.length && session) {
        await apiPost(deps, "/cli/priorities/notes-seen", { short_id, seen_at: Math.max(...shown.map((n) => n.created_at)), conversation_id: session }, { exitOnError: false }).catch(() => {});
      }
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      for (const line of formatPriorityDetail(res)) console.log(line);
    });

  pri
    .command("rank <id> <n>")
    .description("Place a priority at position n among your active ones; the pass never moves it after")
    .option("--json", "The updated priority as JSON")
    .action(async (id: string, n: string, options: { json?: boolean }) => {
      const rank = Number(n);
      if (!Number.isInteger(rank) || rank < 1) fail(`a rank is a whole number from 1, got "${n}"`);
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/move", { short_id: priorityId(id), to: rank, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${row.short_id} now #${row.rank}`);
    });

  pri
    .command("rename <id> <title...>")
    .description("Rename a priority; the pass keeps your title")
    .option("--json", "The updated priority as JSON")
    .action(async (id: string, words: string[], options: { json?: boolean }) => {
      const title = words.join(" ").trim();
      if (!title) fail("a priority needs a title");
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/rename", { short_id: priorityId(id), title, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${row.short_id} renamed`);
    });

  pri
    .command("done <id>")
    .description("Mark a priority done; the pass keeps it done")
    .option("--at <date>", "When it was met (2026-12-20); from the priority's own session, marked done by that session")
    .option("--json", "The updated priority as JSON")
    .action(async (id: string, options: { at?: string; json?: boolean }) => {
      let at: number | undefined;
      try {
        at = options.at ? parseDoneAt(options.at) : undefined;
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      if (at != null && !exactSession()) fail("done --at runs from one of your sessions; codecast could not tell which session this is");
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/done", { short_id: priorityId(id), ...(at != null ? { at } : {}), ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${row.short_id} done${at != null ? ` as of ${new Date(at).toLocaleDateString()}` : ""}`);
    });

  pri
    .command("tell <id> <words...>")
    .description("Tell a priority's session something (a note it reads at its next look); its session starts if it has none")
    .option("--wake", "Wake the session now: said it's done, dropped, its aim or done condition changed")
    .option("--json", "As JSON")
    .action(async (id: string, words: string[], options: { wake?: boolean; json?: boolean }) => {
      const text = words.join(" ").trim();
      if (!text) fail("a note needs words");
      const sessionId = exactSession();
      if (!sessionId) fail("tell runs from one of your sessions; codecast could not tell which session this is");
      const res = await apiPost(deps, "/cli/priorities/tell", { short_id: priorityId(id), text, ...(options.wake ? { wake: true } : {}), conversation_id: sessionId });
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      const s = res.session;
      const session = s.state === "spawned" ? `; started its session ${s.short_id}` : s.state === "waits" ? "; it waits until the priority is restored" : "";
      console.log(`ok note on ${res.short_id}${res.delivered ? ", woke its session" : ""}${session}`);
    });

  pri
    .command("set <id>")
    .description("Set a priority's done condition, the one-line brief of it its list row shows, or its session's progress estimate toward it")
    .option("--done-when <line>", "Its done condition, one line: the goal its session judges")
    .option("--goal <line>", `A brief of the goal for its list row, about 10 words (at most ${GOAL_BRIEF_MAX} characters)`)
    .option("--progress <pct>", "How far along it is toward its done condition, 0-100: the share of the way there, as its session judges it")
    .option("--confidence <level>", `With --progress: how sure the estimate is (${PROGRESS_CONFIDENCES.join(", ")})`)
    .option("--basis <line>", `With --progress: one line on what is done and what is left (at most ${PROGRESS_BASIS_MAX} characters)`)
    .option("--json", "As JSON")
    .action(async (id: string, options: { doneWhen?: string; goal?: string; progress?: string; confidence?: string; basis?: string; json?: boolean }) => {
      if (options.doneWhen === undefined && options.goal === undefined && options.progress === undefined) fail("nothing to set: pass --done-when, --goal or --progress");
      if (options.goal !== undefined && options.goal.trim().length > GOAL_BRIEF_MAX) fail(`a goal brief is at most ${GOAL_BRIEF_MAX} characters; this one is ${options.goal.trim().length}`);
      if (options.progress === undefined && (options.confidence !== undefined || options.basis !== undefined)) fail("--confidence and --basis go with --progress");
      const progress = options.progress === undefined ? undefined : Number(options.progress.replace(/%$/, ""));
      if (progress !== undefined && !Number.isFinite(progress)) fail(`--progress is a percent from 0 to 100; got "${options.progress}"`);
      const res = await apiPost(deps, "/cli/priorities/set", {
        short_id: priorityId(id),
        ...(options.doneWhen !== undefined ? { done_when: options.doneWhen } : {}),
        ...(options.goal !== undefined ? { goal_brief: options.goal } : {}),
        ...(progress !== undefined ? { progress, ...(options.confidence !== undefined ? { confidence: options.confidence } : {}), ...(options.basis !== undefined ? { basis: options.basis } : {}) } : {}),
        ...calledFrom(),
      });
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      if ("done_when" in res) console.log(`ok ${res.short_id} done when: ${res.done_when ?? "(cleared)"}`);
      if ("goal_brief" in res) console.log(`ok ${res.short_id} goal: ${res.goal_brief ?? "(cleared)"}`);
      if (res.goal_changed) console.log(`ok ${res.short_id} goal changed: its progress is reset${res.progress ? "" : "; estimate it against the new goal with --progress"}`);
      if (res.progress) console.log(`ok ${res.short_id} progress: ${res.progress.pct}% (${res.progress.confidence} confidence)`);
    });

  pri
    .command("check <id>")
    .description("Set when an evaluating priority's session next checks its done condition; its session is woken then")
    .requiredOption("--at <when>", "A span ahead (40m, 12h, 2d, 1w) or a date (2026-12-20)")
    .option("--json", "The updated priority as JSON")
    .action(async (id: string, options: { at: string; json?: boolean }) => {
      let at: number;
      try {
        at = parseSnoozeUntil(options.at);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/check", { short_id: priorityId(id), at, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${row.short_id} checks at ${new Date(row.check_at ?? at).toLocaleString()}`);
    });

  for (const [verb, unlink, description] of [
    ["link", false, "Link a task or plan (ct-N, pl-N) to a priority; the pass keeps it there"],
    ["unlink", true, "Take a task or plan (ct-N, pl-N) off a priority's links"],
  ] as const) {
    pri
      .command(`${verb} <id> <ref>`)
      .description(description)
      .option("--json", "As JSON")
      .action(async (id: string, ref: string, options: { json?: boolean }) => {
        const res = await apiPost(deps, "/cli/priorities/link", { short_id: priorityId(id), ref, ...(unlink ? { unlink: true } : {}), ...calledFrom() });
        if (options.json) return console.log(JSON.stringify(res, null, 2));
        console.log(`ok ${res.ref} ${unlink ? "unlinked from" : res.linked ? "linked to" : "was already on"} ${res.short_id}`);
      });
  }

  for (const [verb, path, said, description] of [
    ["set-aside", "/cli/priorities/set-aside", "set aside", "Set a priority aside; the pass leaves it there until you restore it"],
    ["close", "/cli/priorities/close", "closed", "Close a priority unfinished: it shows with an ✕ in the Completed timeline"],
    ["restore", "/cli/priorities/restore", "active", "Bring a stashed, quiet, sleeping or closed priority back to active"],
  ] as const) {
    pri
      .command(`${verb} <id>`)
      .description(description)
      .option("--json", "The updated priority as JSON")
      .action(async (id: string, options: { json?: boolean }) => {
        const row: PriorityRow = await apiPost(deps, path, { short_id: priorityId(id), ...calledFrom() });
        if (options.json) return console.log(JSON.stringify(row, null, 2));
        console.log(`ok ${row.short_id} ${said}`);
      });
  }

  pri
    .command("snooze <id> <until>")
    .description("Snooze an active priority: it keeps its rank and sleeps until then (2d, 1w, 12h or a date like 2026-12-20); restore wakes it early")
    .option("--json", "The updated priority as JSON")
    .action(async (id: string, until: string, options: { json?: boolean }) => {
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/snooze", { short_id: priorityId(id), until: parseSnoozeUntil(until), ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${row.short_id} sleeps until ${new Date(row.snoozed_until ?? 0).toLocaleString()}`);
    });

  pri
    .command("merge <id>")
    .description("Merge a priority into another of yours: its sessions, tasks, plans and corrections move there")
    .requiredOption("--into <id>", "The priority that stays")
    .option("--json", "The surviving priority as JSON")
    .action(async (id: string, options: { into: string; json?: boolean }) => {
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/merge", { short_id: priorityId(id), into: priorityId(options.into), ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${priorityId(id)} merged into ${row.short_id}`);
    });

  const session = pri.command("session").description("Place one of your sessions; the pass keeps where you put it");

  session
    .command("move <session> <to>")
    .description("Put a session on a priority (pri-N)")
    .option("--json", "The priority as JSON")
    .action(async (sessionId: string, to: string, options: { json?: boolean }) => {
      const short_id = priorityTarget(to);
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/session-move", { session: sessionId, short_id, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${sessionId} -> ${short_id}`);
    });

  session
    .command("not-this <session>")
    .description("Take a session off its priority; the pass never puts it back there")
    .option("--json", "The priority it left as JSON")
    .action(async (sessionId: string, options: { json?: boolean }) => {
      const row: PriorityRow = await apiPost(deps, "/cli/priorities/session-not-this", { session: sessionId, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(row, null, 2));
      console.log(`ok ${sessionId} is not part of ${row.short_id}`);
    });

  pri
    .command("correct <target> <text...>")
    .description("Tell the pass what it got wrong about a priority (pri-N); every later pass reads it")
    .option("--json", "The correction as JSON")
    .action(async (target: string, words: string[], options: { json?: boolean }) => {
      const short_id = priorityTarget(target);
      const text = words.join(" ").trim();
      if (!text) fail("a correction needs words");
      const c: PriorityCorrection = await apiPost(deps, "/cli/priorities/correct", { short_id, text, ...calledFrom() });
      if (options.json) return console.log(JSON.stringify(c, null, 2));
      console.log(`ok correction ${c._id} on ${short_id}: the next pass reads it`);
    });

  pri
    .command("correction")
    .description("Your corrections (cast priorities show lists them)")
    .command("delete <correction>")
    .description("Delete a correction; passes stop reading it")
    .action(async (id: string) => {
      await apiPost(deps, "/cli/priorities/correction-delete", { correction_id: id });
      console.log(`ok correction ${id} deleted`);
    });

  pri
    .command("history")
    .description("Typing per day on each priority you can see, its owner's, and on your sessions no priority holds")
    .option("--days <n>", "How many days (up to 30)", "15")
    .option("--team <name|id|personal>", TEAM_HELP)
    .option("--json", "As JSON")
    .action(async (options: { days: string; team?: string; json?: boolean }) => {
      const days = Number(options.days);
      if (!Number.isInteger(days) || days < 1) fail(`--days takes a whole number from 1, got "${options.days}"`);
      const res = await apiPost(deps, "/cli/priorities/history", { days, tz_offset_minutes: new Date().getTimezoneOffset(), ...(await scope(deps, options.team, exactSession())) }, { read: true });
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      for (const line of formatHistory(res)) console.log(line);
    });

  pri
    .command("run")
    .description("Run one pass now over your new sessions; results land in about a minute")
    .option("--team <name|id|personal>", TEAM_HELP)
    .option("--json", "As JSON")
    .action(async (options: { team?: string; json?: boolean }) => {
      const res = await apiPost(deps, "/cli/priorities/run", await scope(deps, options.team, exactSession()));
      if (options.json) return console.log(JSON.stringify(res, null, 2));
      console.log(res.note);
      for (const s of res.skipped ?? []) console.log(`not run in ${s.workspace}: ${s.reason}`);
    });
}
