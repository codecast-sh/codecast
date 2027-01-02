import { ASSIGNEE_MEANS, isRoleAssignee, type AssigneeInfo } from "@codecast/shared/contracts/orgAssignee";
import type { ChangeGuide } from "@codecast/shared/contracts/changeGuide";
import { STALE_TASK_WORDS, TASK_EFFORTS } from "@codecast/shared/tasks";

// `cast task start` claims a task. Who the claim belongs to depends on who ran
// it. A person at a terminal is the assignee. An agent inside a session runs
// under the owner's token, so "me" would resolve to the owner: the task would
// land on the human board, enroll the owner in the thread, and notify the
// owner that they assigned themselves. The agent's claim is the session
// binding (conversation_id) alone, never an assignee.
//
// The session id must be the caller's OWN, never a guess: the server reads
// the session's role off it (a hand's start hands the task to its role, a
// hand's verdict is refused as its own role's), so a person at a plain
// terminal handed "the one transcript active in the last five minutes" would
// give a task to a hand's role or be refused as a hand. The task verbs read
// `ownSessionId` (the agent's own exported id, then the process walk), which
// is the same witness that stamps source:"agent" on create.

/** `unclaimed`: the start is nobody's (a subagent's, whose parent session never asked): the task moves, its assignee and binding stay. */
export function buildTaskStartBody(shortId: string, sessionId: string | null, opts: { take?: boolean; unclaimed?: boolean } = {}): Record<string, any> {
  const body: Record<string, any> = { short_id: shortId, status: "in_progress", ...(opts.unclaimed ? {} : taskClaimant(sessionId)) };
  if (opts.take) body.take = true;
  return body;
}

/** Who a start is for: the session, else the person. */
export function taskClaimant(sessionId: string | null): { conversation_id: string } | { assignee: "me" } {
  return sessionId ? { conversation_id: sessionId } : { assignee: "me" };
}

/** `cast task ready [--claim]`: the ready list's filters and the caller's own
 *  session; with no session the list and the claim are the person's. A
 *  session's frontier holds its own ephemeral tasks only (TG9). A claim takes only a
 *  task that is unassigned or already the caller's (or its role's), and a
 *  task untouched 30 days only with `--stale` (task-graph.md TG7). */
export function buildTaskClaimBody(filters: Record<string, any>, sessionId: string | null, opts: { stale?: boolean } = {}): Record<string, any> {
  return { ...filters, ...(sessionId ? { conversation_id: sessionId } : {}), ...(opts.stale ? { stale: true } : {}) };
}

/** What a claim that took nothing says, naming `--stale` when stale work was
 *  passed over and counting the ready tasks it may not take, so an agent told
 *  there is nothing left does not stop early or read `cast task ready` as a
 *  contradiction. */
export function unclaimedLine(claim: { skipped?: unknown[]; more?: boolean; stale_passed?: number; others_passed?: number } | null | undefined): string {
  const stale = claim?.stale_passed ? ` ${claim.stale_passed} ${STALE_TASK_WORDS} passed over (claim with --stale).` : "";
  const n = claim?.others_passed ?? 0;
  const others = n ? ` ${n} ready task${n === 1 ? " is" : "s are"} assigned to others or held by a decision (cast task ready lists them).` : "";
  if (!claim?.more) return `No ready tasks to claim.${stale}${others}`;
  const passed = claim.skipped?.length ? `, passed over ${claim.skipped.length}` : "";
  return `No task claimed${passed}. More ready tasks exist past those tried: narrow with --plan, --project or -q.${stale}`;
}

// `--model`, `--effort` and `--ephemeral` on create and update (task-graph.md
// TG8, TG9). An effort is checked here so a typo is refused by name rather
// than by the server's validator; "" clears a model or an effort.
export function taskHintBody(options: { model?: string; effort?: string; ephemeral?: boolean }): Record<string, any> {
  const body: Record<string, any> = {};
  if (options.model !== undefined) body.model = options.model;
  if (options.effort !== undefined) {
    if (options.effort && !(TASK_EFFORTS as readonly string[]).includes(options.effort)) {
      throw new Error(`Unknown --effort "${options.effort}". Use: ${TASK_EFFORTS.join(", ")}, or '' to clear`);
    }
    body.effort = options.effort;
  }
  if (options.ephemeral) body.ephemeral = true;
  return body;
}

/** `cast task create --under <id>`: a task takes the new one as its subtask, a plan as one of its tasks, a priority as one of its linked tasks. */
export function underTarget(raw: string, options: { parent?: string; plan?: string }): { parent_id?: string; plan_id?: string; under_priority?: string } {
  const ref = raw.trim().toLowerCase();
  const kind = /^(ct|pl|pri)-\d+$/.exec(ref)?.[1];
  if (!kind) throw new Error(`--under takes a task, plan or priority id (ct-N, pl-N or pri-N), got "${raw}"`);
  if (kind === "ct" && options.parent) throw new Error("Use --under or --parent, not both");
  if (kind === "pl" && options.plan) throw new Error("Use --under or --plan, not both");
  return kind === "ct" ? { parent_id: ref } : kind === "pl" ? { plan_id: ref } : { under_priority: ref };
}

// `cast task ready`: the frontier comes in the order work should be taken, with
// tasks nobody touched in 30 days last and flagged `stale` (TG7). They fold into
// a count unless asked for.
export function foldStaleTasks<T extends { stale?: boolean }>(tasks: T[], showStale: boolean): { shown: T[]; folded: number } {
  if (showStale) return { shown: tasks, folded: 0 };
  const shown = tasks.filter((t) => !t.stale);
  return { shown, folded: tasks.length - shown.length };
}

/** The most rows `cast task ready` asks for. */
export const READY_LIST_LIMIT = 300;

/** The frontier's closing count. A list that filled `READY_LIST_LIMIT` was cut
 *  short, stale rows first since they sort last, so both counts are floors. */
export function readyCountLine(shown: number, folded: number, listed: number): string {
  const floor = listed >= READY_LIST_LIMIT ? "+" : "";
  const foldNote = folded ? `, ${folded}${floor} more ${STALE_TASK_WORDS} (--stale lists them)` : "";
  return `${shown}${floor} ready${foldNote}`;
}

// A task has one owning session (convex lib/taskOwner.ts). The start that
// moved the binding names each session it released; one still working is the
// taker's to tell, because it keeps acting on the task until it hears.
export function releasedOwnerLines(result: { released_owners?: Array<{ short_id: string; live: boolean }> } | null | undefined): string[] {
  return (result?.released_owners ?? []).map((o) => o.live
    ? `Took ownership from ${o.short_id}, which is still working: tell it with cast send ${o.short_id} "..."`
    : `Took ownership from ${o.short_id}, which had gone quiet`);
}

// `cast task start` from a session that works for a role hands the task to that
// role (org-roles-run-work.md R5). The server decides, because it holds the
// session's role pointer; the CLI only says what happened.
export function startedForRoleLine(result: { assigned_role?: { handle: string; name: string } | null } | null | undefined): string | null {
  const role = result?.assigned_role;
  return role ? `Assigned to @${role.handle} (${role.name}), the role this session works for` : null;
}

// A start moves the task even when the workspace rule keeps it from binding
// the caller's session (the session and the task sit in different workspaces,
// e.g. a session private to its owner on a team's task): the board then shows
// the task in progress with no session on it, so the start says so instead of
// reading as a claim. The flag proves only the mismatch, so the line names no cause.
export function unboundStartLine(result: { unbound?: string | null } | null | undefined, shortId: string): string | null {
  return result?.unbound === "workspace"
    ? `${shortId} is in progress but not bound to this session: the session and ${shortId} are in different workspaces, so the task shows no session on it`
    : null;
}

// What `cast task start` prints after "Started": the role that took it, when
// one did, and always what an assignee means (R7), because the start is the
// moment a session reads the task's names and decides what it may do.
export function startedLines(result: Parameters<typeof startedForRoleLine>[0] & Parameters<typeof releasedOwnerLines>[0]): string[] {
  const role = startedForRoleLine(result);
  return [...releasedOwnerLines(result), ...(role ? [role] : []), ASSIGNEE_MEANS];
}

// `cast task ls --chain`: one group per assignee, the person first and then
// each role under them by handle, so a reader sees whose work each row is
// without reading a column. Rows keep the order the server gave them. A role
// is told from a person by the contract's shape on the row (`assignee_info`,
// orgAssignee.ts), never by the look of its label.
export function groupTasksByAssignee<T extends { assignee?: string; assignee_name?: string; assignee_info?: AssigneeInfo | null }>(tasks: T[]): Array<{ label: string; role: boolean; tasks: T[] }> {
  const groups = new Map<string, { label: string; role: boolean; tasks: T[] }>();
  for (const t of tasks) {
    const key = t.assignee ?? "";
    const group = groups.get(key) ?? { label: t.assignee_name || t.assignee || "Nobody", role: isRoleAssignee(t.assignee_info), tasks: [] };
    group.tasks.push(t);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(a.role) - Number(b.role) || a.label.localeCompare(b.label));
}

// ─── Structured handoff and review verdict (docs/architecture/the-line.md L2, L3)

export const HANDOFF_STATUSES = ["done", "blocked", "needs_context"] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export const REVIEW_VERDICTS = ["approve", "changes", "reject"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export interface HandoffInput {
  status: HandoffStatus;
  evidence: string;
  files?: string[];
  pr?: string;
  /** Page slugs attached as evidence (the-line.md L6), listed in the comment. */
  pages?: string[];
  /** The author's walkthrough of the change (ct-57527), hunks attached. */
  guide?: ChangeGuide;
  /** Labels the handoff adds to the task, beside the ones it has, named in the comment. */
  labels?: string[];
}

/** `--files a,b` → ["a", "b"]; blanks dropped. */
export function parseFilesFlag(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const files = raw.split(",").map((f) => f.trim()).filter(Boolean);
  return files.length ? files : undefined;
}

/** `--label a --label b,c` → ["a", "b", "c"], each once; blanks dropped. */
export function parseLabelFlags(raw: readonly string[] | undefined): string[] | undefined {
  const labels = [...new Set((raw ?? []).flatMap((l) => l.split(",")).map((l) => l.trim()).filter(Boolean))];
  return labels.length ? labels : undefined;
}

/** `--labels` on an update replaces the whole set: "a, b" → ["a", "b"], and "", blanks or "none" → [] (clears). */
export function parseLabelsReplacement(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw.trim().toLowerCase() === "none") return [];
  return parseLabelFlags([raw]) ?? [];
}

/**
 * The assignee filter for `cast task ls`. --mine is --assignee me, the same
 * flag search, feed, pr and decide take; naming both is a mistake, not a merge.
 */
export function listAssigneeFilter(opts: { mine?: boolean; assignee?: string }): string | undefined {
  if (opts.mine && opts.assignee) throw new Error("--mine is --assignee me; pass one of them.");
  return opts.mine ? "me" : opts.assignee || undefined;
}

// Words for how work ended that are not a handoff status. A handoff always
// moves the task to in_review, so in_review and review mean done.
const HANDOFF_ALIASES: Record<string, HandoffStatus> = {
  in_review: "done", review: "done", complete: "done", completed: "done", finished: "done", verified: "done",
  stuck: "blocked", needs_input: "needs_context", needs_info: "needs_context",
};

export function parseHandoffStatus(raw: string | undefined): HandoffStatus {
  const key = raw?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
  if ((HANDOFF_STATUSES as readonly string[]).includes(key)) return key as HandoffStatus;
  const alias = HANDOFF_ALIASES[key];
  if (alias) return alias;
  throw new Error(`--status must be one of ${HANDOFF_STATUSES.join(", ")} (how the work ended; the task moves to in_review either way)`);
}

export function parseReviewVerdict(raw: string | undefined): ReviewVerdict {
  if (!raw || !(REVIEW_VERDICTS as readonly string[]).includes(raw)) {
    throw new Error(`verdict must be one of ${REVIEW_VERDICTS.join(", ")}`);
  }
  return raw as ReviewVerdict;
}

// A hand ends its turn with a handoff: the task moves to in_review carrying
// what was done and how it was checked, so the role reads the task, never the
// transcript. Rides /cli/work/update; the comment body is a second call. The
// update writes a task's labels whole, so added labels go after `taskLabels`,
// the ones the task has, and none are written when it has them all.
export function buildTaskHandoffBody(shortId: string, sessionId: string | null, input: HandoffInput, taskLabels: readonly string[] = []): Record<string, any> {
  if (!input.evidence.trim()) throw new Error("--evidence is required (what you verified, or why you stopped)");
  const body: Record<string, any> = {
    short_id: shortId,
    status: "in_review",
    execution_status: input.status,
    verification_evidence: input.evidence,
  };
  if (input.files?.length) body.files_changed = input.files;
  if (input.guide) body.change_guide = input.guide;
  const added = (input.labels ?? []).filter((l) => !taskLabels.includes(l));
  if (added.length) body.labels = [...taskLabels, ...added];
  if (sessionId) body.conversation_id = sessionId;
  return body;
}

export function handoffCommentText(input: HandoffInput): string {
  const lines = [`Handoff: ${input.status}`, "", input.evidence.trim()];
  if (input.files?.length) lines.push("", `Files: ${input.files.join(", ")}`);
  if (input.pr) lines.push("", `PR: ${input.pr}`);
  if (input.pages?.length) lines.push("", `Pages: ${input.pages.map((slug) => `/a/${slug}`).join(", ")}`);
  if (input.guide) lines.push("", `Guide: ${input.guide.steps.length} step${input.guide.steps.length === 1 ? "" : "s"}, on the task's evidence`);
  if (input.labels?.length) lines.push("", `Labelled: ${input.labels.join(", ")}`);
  return lines.join("\n");
}

// The verdict moves the task and records who judged it in the same write:
// approve closes it, changes sends it back to the implementer, reject reopens
// it as blocked so a person decides what happens next.
export const VERDICT_STATUS: Record<ReviewVerdict, string> = {
  approve: "done",
  changes: "in_progress",
  reject: "open",
};

export function buildTaskVerdictBody(shortId: string, sessionId: string | null, verdict: ReviewVerdict, note?: string): Record<string, any> {
  const body: Record<string, any> = {
    short_id: shortId,
    status: VERDICT_STATUS[verdict],
    review_verdict: verdict,
  };
  if (verdict === "reject") body.execution_status = "blocked";
  if (note?.trim()) body.review_note = note.trim();
  if (sessionId) body.conversation_id = sessionId;
  return body;
}

/** What a handoff or a verdict says when a person's open decision kept the task where it was (the-line.md L5). */
export function heldStay(shortId: string, held: { decision: string; station: string }): { stays: string; hint: string } {
  return {
    stays: `it stays at ${held.station}, held by ${held.decision}`,
    hint: `${held.decision} is a person's to answer, and their answer moves the task. To park until then: cast task dep ${shortId} --blocked-by ${held.decision}`,
  };
}

export function verdictCommentText(verdict: ReviewVerdict, note?: string): string {
  return note?.trim() ? `Verdict: ${verdict}\n\n${note.trim()}` : `Verdict: ${verdict}`;
}
