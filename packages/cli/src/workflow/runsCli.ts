// `cast workflow runs | show | cancel`: reading a run and stopping one.
//
// The list asks the server for slim rows (no station sessions): each session
// carries its station's report and handoff, and a page of them outgrew the
// call's time limit and printed megabytes of JSON. A backend from before
// `slim` rejects the field, so the list asks again without it and slims the
// rows here, and the output is the same either way.

import { apiPost, isOlderBackendRefusal, type PublishDeps } from "../castApi.js";
import { c, fmt } from "../colors.js";
import { formatAge } from "../decideCommand.js";
import { ownRestartOf } from "@codecast/shared/contracts/runRestart";
import { awaySendsOf, failedDeploysOf, stuckTargetsOf } from "@codecast/shared/contracts/deployStop";
import { sessionEndWords } from "@codecast/shared/contracts/sessionEnd";
import { failedBeforeOutsideMerge, isCarriedOutcome, outsideMergeLine, type OutsideMergeRun } from "@codecast/shared/contracts/stationOutcome";
import { runFlow } from "../taskShow.js";
import { leasePlaceWords, type LeasePlace } from "@codecast/shared/contracts/leasePlace";

export interface RunNode {
  node_id: string;
  status: string;
  outcome?: string;
  session_id?: string;
  started_at?: number;
  completed_at?: number;
  label?: string;
  visits?: number;
  /** Times this stay asked the station, when the run asked it again in place; its started_at is the first ask's. */
  asks?: number;
  cost_usd?: number;
  session?: unknown;
}

export interface RunListRow {
  _id: string;
  status: string;
  fail_reason?: string;
  runner_device?: string;
  /** The runner machine's name, when the server knows it (an older one sends none). */
  runner_device_name?: string;
  current_node_id?: string;
  current_node_label?: string;
  task_short_id?: string;
  plan_short_id?: string;
  workflow_name?: string;
  workflow_slug?: string;
  workflow_label?: string;
  gate_decision_short_id?: string;
  gate_decision_status?: string;
  gate_answer?: string;
  /** The session whose change the run carries. */
  subject_conversation_id?: string;
  node_statuses?: RunNode[];
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

/** A row without what only the web draws: station sessions and per-station graph hashes. */
export function slimRun<T extends Record<string, any>>(run: T): T {
  const { graph_nodes: _g, ...rest } = run as any;
  return {
    ...rest,
    ...(Array.isArray(run.node_statuses) ? { node_statuses: run.node_statuses.map(({ session: _s, ...node }: any) => node) } : {}),
  } as T;
}

const BY_TASK_ONLY = "this backend finds another person's run by its task or plan only";

/** The run rows a filter names, slim unless `sessions`. */
export async function fetchRuns(deps: PublishDeps, filter: Record<string, unknown>, opts: { sessions?: boolean } = {}): Promise<RunListRow[]> {
  const ask = async (body: Record<string, unknown>) => apiPost(deps, "/cli/workflow-runs/list", body, { read: true, exitOnError: false });
  let result: any;
  try {
    result = await ask(opts.sessions ? filter : { ...filter, slim: true });
  } catch (err) {
    if (opts.sessions || !isOlderBackendRefusal(err)) throw err;
    if (filter.run_id) throw new Error(`${BY_TASK_ONLY}: pass the ct-N (or pl-N) the run is bound to`);
    result = await ask(filter);
  }
  const runs: RunListRow[] = Array.isArray(result?.runs) ? result.runs : [];
  return opts.sessions ? runs : runs.map(slimRun);
}

/** The newest run a ref names: a task (ct-N), a plan (pl-N), or a run id. */
export async function runByRef(deps: PublishDeps, ref: string, opts: { sessions?: boolean } = {}): Promise<RunListRow | null> {
  const filter = /^ct-\d+$/i.test(ref) ? { task_id: ref } : /^pl-\d+$/i.test(ref) ? { plan_id: ref } : { run_id: ref };
  try {
    const [row] = await fetchRuns(deps, { ...filter, limit: 1 }, opts);
    return row ?? null;
  } catch (err) {
    if (!("run_id" in filter) || !(err instanceof Error) || !err.message.startsWith(BY_TASK_ONLY)) throw err;
    // A backend that lists by task or plan only still hands its owner a run by id.
    const got = await apiPost(deps, "/cli/workflow-runs/get", { run_id: ref }, { read: true, exitOnError: false }).catch(() => null);
    if (!got?.run) throw err;
    return opts.sessions ? got.run : slimRun(got.run);
  }
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m}m` : `${(m / 60).toFixed(1)}h`;
}

const STATUS_MARK: Record<string, string> = { completed: "✓", failed: "✗", running: "▸", pending: "·" };

/**
 * The options a gate's routes offer, by gate and key ("[S] Approve merge :: …" out of decide__decide is s →
 * Approve merge): a gate's outcome is the key a person picked, which reads as the option's words.
 */
export function gateAnswers(edges: ReadonlyArray<{ from: string; label?: string | null }>): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const e of edges) {
    const m = /^\s*\[(\w)\]\s*([^:]*?)\s*(?:::|$)/.exec(e.label ?? "");
    if (!m) continue;
    if (!out.has(e.from)) out.set(e.from, new Map());
    out.get(e.from)!.set(m[1].toLowerCase(), m[2]);
  }
  return out;
}

/** `cast workflow show`: the run, then each station it reached in order, with its session, time and outcome. `place`
 *  is the run's place in its repository's lease line, shown on the station running now. */
export function formatRunDetail(run: RunListRow, labels: Map<string, string> = new Map(), now: number = Date.now(), answers: Map<string, Map<string, string>> = new Map(), place: LeasePlace | null = null): string {
  const flow = runFlow(run);
  const bound = run.task_short_id ?? run.plan_short_id;
  const lines = [`${c.bold}${flow}${c.reset}${bound ? ` ${bound}` : ""}  ${run.status}  ${fmt.muted(run._id)}`];
  const facts = [
    `started ${formatAge(now - run.created_at)}`,
    `updated ${formatAge(now - run.updated_at)}`,
    run.runner_device ? `machine ${run.runner_device_name ?? run.runner_device.slice(0, 12)}` : null,
  ].filter(Boolean);
  lines.push(`  ${fmt.muted(facts.join(", "))}`);
  if (run.fail_reason) lines.push(`  ${c.red}failed:${c.reset} ${sessionEndWords(run.fail_reason)}`);
  // Its pull request merged outside the run (deployCarries.recordOutsideMerge): the stations that failed before it are moot.
  const outside = outsideMergeLine(run as OutsideMergeRun);
  if (outside) lines.push(`  ${outside}.`);
  if (run.gate_decision_short_id) {
    lines.push(`  gate ${run.gate_decision_short_id} ${run.gate_decision_status ?? ""}${run.gate_answer ? `: ${run.gate_answer}` : ""}`.trimEnd());
  }
  const nodes = run.node_statuses ?? [];
  if (!nodes.length) {
    lines.push(fmt.muted("  no station has started"));
    return lines.join("\n");
  }
  const name = (n: RunNode) => {
    const label = n.label ?? labels.get(n.node_id);
    return label && label !== n.node_id ? `${n.node_id} (${label})` : n.node_id;
  };
  const width = Math.max(...nodes.map((n) => name(n).length));
  for (const n of nodes) {
    const took = n.started_at !== undefined ? duration((n.completed_at ?? now) - n.started_at) : null;
    const moot = failedBeforeOutsideMerge(run as OutsideMergeRun, n);
    const bits = (moot ? [`${outside![0].toLowerCase()}${outside!.slice(1)}`, took] : [
      n.status,
      took ? (n.completed_at ? took : `${took} so far`) : null,
      n.outcome ? (answers.get(n.node_id)?.get(n.outcome.toLowerCase()) ? `answered ${answers.get(n.node_id)!.get(n.outcome.toLowerCase())}` : isCarriedOutcome(n.outcome) ? "ended red, carried on" : `outcome ${n.outcome}`) : null,
      n.visits && n.visits > 1 ? `${n.visits} visits` : null,
      n.asks && n.asks > 1 ? `asked ${n.asks} times` : null,
      place && n.status === "running" && n.node_id === run.current_node_id ? leasePlaceWords(place, now) : null,
      n.session_id ? `session ${n.session_id}` : null,
    ]).filter(Boolean);
    // A station that ended red and the run went on past it (contracts/stationOutcome.ts) passed nothing; one that
    // failed before a person merged the change outside the run is moot.
    const mark = moot ? "-" : isCarriedOutcome(n.outcome) ? "~" : STATUS_MARK[n.status] ?? " ";
    const here = n.node_id === run.current_node_id && run.status !== "completed" ? " <" : "";
    lines.push(`  ${mark} ${name(n).padEnd(width)}  ${bits.join(", ")}${here}`);
    const waiting = n.status === "running" ? waitingWords(run.waiting_on_session, n.node_id) : null;
    if (waiting) lines.push(`    ${waiting}`);
  }
  return lines.join("\n");
}

/** What a station waits on in a session (the run's waiting_on_session): a person, when the session asked one, else the session itself. */
function waitingWords(on: unknown, nodeId: string): string | null {
  const w = on as { node_id?: string; conversation_id?: string; note?: string; blocked?: boolean } | null | undefined;
  if (!w || w.node_id !== nodeId || !w.conversation_id) return null;
  const session = w.conversation_id.slice(0, 7);
  const line = (w.note ?? "").split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? "";
  const said = line.length > 200 ? `${line.slice(0, 199)}…` : line;
  return w.blocked ? `${c.yellow}waiting for a person:${c.reset} ${said || "(no detail)"} (asked by session ${session})` : `waiting on session ${session}${said ? `: ${said}` : ""}`;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * How a failed run goes on, the same restart the session heard and the run page offers: for a change already on main
 * (its merge recorded, or a Deploy stop naming the deploys that failed) the deploy that takes it live, as the run page's
 * Open Deploys does, since running it again would land nothing; else the resume its stop names in the graph's own words
 * (`stop`, read before any $var was filled in, so a reviewer's finding or a merge's output quoted into the reason names
 * none), else the restart the runner's own words for the stop name (a worktree something reset or rebased:
 * shared/contracts/runRestart.ts), else for a run that ships a change a fresh run once the change is fixed (Ship
 * again), else a resume at the station it stopped at. A run bound to no task cannot be resumed.
 */
export function restartHint(run: { task_short_id?: string | null; workflow_slug?: string | null; takes_change?: boolean | null; current_node_id?: string | null; fail_reason?: string | null; merge?: { sha?: string | null; outside?: boolean | null; by?: string | null } | null }, stop?: string | null): string {
  const landed = landedHint(run);
  if (landed) return landed;
  const task = run.task_short_id;
  if (!task) return "it is bound to no task, so it cannot be resumed: start it again";
  const at = /`cast workflow resume \S*\s*--at ([\w-]+)`/.exec(stop ?? "")?.[1];
  if (at) return `resume it: cast workflow resume ${task} --at ${at}`;
  const own = ownRestartOf(run.fail_reason);
  if (own) return `to ship the run's worktree as it stands now, run it again: ${own}`;
  if (run.takes_change && run.workflow_slug) return `once the change is fixed, run it again: cast flow run ${run.workflow_slug} --task ${task}`;
  if (run.current_node_id) return `try it again from where it stopped: cast workflow resume ${task} --at ${run.current_node_id}`;
  return `try it again from its start: cast workflow resume ${task} --at start`;
}

/**
 * A landed change's way on: the next deploy of each target its Deploy stop names (failed, or not live). A stop that
 * names none (a run cancelled while it waited, a flow with no deploy targets) says only what is true: it is on main.
 */
function landedHint(run: { fail_reason?: string | null; merge?: { sha?: string | null; outside?: boolean | null; by?: string | null } | null }): string | null {
  const failed = [...failedDeploysOf(run.fail_reason), ...awaySendsOf(run.fail_reason)];
  if (!run.merge?.sha && !failed.length) return null;
  const targets = failed.length ? failed.map((f) => f.target) : stuckTargetsOf(run.fail_reason);
  // Its pull request merged outside the run (deployCarries.recordOutsideMerge): the change is someone else's merge, on main all the same.
  const outside = run.merge?.outside ? `, merged outside the run${run.merge.by ? ` by ${run.merge.by}` : ""}` : "";
  const onMain = `it is on main${run.merge?.sha ? ` as ${run.merge.sha.slice(0, 7)}` : ""}${outside}, so running it again lands nothing`;
  if (!targets.length) return `${onMain}; where it is live: cast line deploy targets`;
  const see = targets.length === 1 ? `cast line deploy targets --target ${targets[0]}` : "cast line deploy targets";
  return `${onMain}: the next ${targets.join(" and ")} deploy${targets.length > 1 ? "s take" : " takes"} it live (${see})`;
}

/**
 * The graph's own words for the stop a failed run ended at: the run's own node when its graph keeps a stop, else the
 * shipped template's stop node, judged per node: only when the run's graph has that node with the template's label
 * (a variant that extends the template keeps its stop nodes, whatever stations it adds). A repo's own node at that id
 * (another label, or a node the template lacks) names no restart rather than the library's (a stored row keeps no
 * stop). Without the run's nodes (the server could not say), the template's stop stands.
 */
export async function stopWords(run: { workflow_slug?: string | null; current_node_id?: string | null }, nodes?: Array<{ id: string; label?: string | null; stop?: string | null }> | null): Promise<string | null> {
  if (!run.current_node_id) return null;
  const own = nodes?.find((n) => n.id === run.current_node_id);
  if (nodes && !own) return null;
  if (own?.stop) return own.stop;
  const { BUILTIN_WORKFLOW_TEMPLATES } = await import("./templates.js");
  const src = run.workflow_slug ? (BUILTIN_WORKFLOW_TEMPLATES as Record<string, string>)[run.workflow_slug] : undefined;
  if (!src) return null;
  try {
    const shipped = (await import("./parser.js")).parseWorkflowSource(src).nodes.get(run.current_node_id);
    return shipped && (!own || (shipped.label ?? shipped.id) === (own.label ?? own.id)) ? shipped.stop ?? null : null;
  } catch {
    return null;
  }
}

/** `cast workflow show <run>`. */
export async function showRun(deps: PublishDeps, ref: string, options: { sessions?: boolean; json?: boolean }): Promise<void> {
  const run = await runByRef(deps, ref, { sessions: options.sessions }).catch((e: Error) => fail(e.message));
  if (!run) fail(`${ref} has no run`);
  if (options.json) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  // Station labels live on the graph the run executes; only its owner reads that, and the ids stand alone without it. A
  // running run's station may wait in (or hold) its repository's lease; a backend from before that read answers 404.
  const [got, place] = await Promise.all([
    apiPost(deps, "/cli/workflow-runs/get", { run_id: run._id }, { read: true, exitOnError: false }).catch(() => null),
    run.status === "running" ? apiPost(deps, "/cli/repo-lease/place", { run_id: run._id }, { read: true, exitOnError: false }).catch(() => null) : null,
  ]);
  const labels = new Map<string, string>((got?.workflow?.nodes ?? []).map((n: { id: string; label?: string }) => [n.id, n.label ?? n.id]));
  console.log(formatRunDetail(run, labels, Date.now(), gateAnswers(got?.workflow?.edges ?? []), typeof place?.since === "number" ? place : null));
  if (run.status === "failed") console.log(fmt.muted(`\n  ${restartHint(run, await stopWords(run, got?.workflow?.nodes ?? null))}`));
  else if (run.status === "running" || run.status === "paused" || run.status === "pending") console.log(fmt.muted(`\n  stop it: cast workflow cancel ${ref} --reason "<why>"`));
}

/** Why session `me` (its short id) may not cancel a change's run, or null: only the session whose change it carries may,
 *  and a person. On 2026-12-29 one session keeping a queue of its own had cancelled 22 runs of other sessions' changes,
 *  each of which began again from nothing. */
export function cancelRefusal(run: Pick<RunListRow, "workflow_slug" | "workflow_name" | "subject_conversation_id">, me: string | null): string | null {
  const owner = run.subject_conversation_id;
  if (!me || !owner || (run.workflow_slug ?? run.workflow_name) !== "change" || owner.startsWith(me)) return null;
  return `this run carries session ${owner.slice(0, 7)}'s change, so only that session or a person may cancel it (a person: from the run's page). Changes go out on their own; there is no queue to keep.`;
}

/** `cast slot first <run>`: ahead of every other run in its machine's line for a check round. */
export async function putRunFirst(deps: PublishDeps, ref: string, options: { json?: boolean }): Promise<void> {
  const run = await runByRef(deps, ref).catch((e: Error) => fail(e.message));
  if (!run) fail(`${ref} has no run`);
  const from = deps.detectCurrentSessionId() ?? undefined;
  const r = await apiPost(deps, "/cli/workflow-runs/first", { run_id: run._id, ...(from ? { from_session: from } : {}) }, { exitOnError: false }).catch((e: Error) => fail(e.message));
  if (options.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`${c.green}ok${c.reset} ${ref} goes first on its machine for each check round, from its next look within 30 s; its page says who put it there (${r.by}). A round already running is not stopped.`);
}

/** `cast workflow cancel <run>`. */
export async function cancelRun(deps: PublishDeps, ref: string, options: { json?: boolean; reason?: string; then?: string }): Promise<void> {
  if (options.then && options.then !== "requeue" && options.then !== "replaced") fail(`--then takes requeue or replaced, not "${options.then}"`);
  if (options.then === "replaced" && !options.reason?.trim()) fail("--then replaced needs --reason naming the change that carries it");
  const run = await runByRef(deps, ref).catch((e: Error) => fail(e.message));
  if (!run) fail(`${ref} has no run`);
  if (run.status === "completed" || run.status === "failed") fail(`${ref}'s run already ended (${run.status}); nothing to cancel`);
  // The run's stop names this session and the reason, so who cancelled what and why reads from the run (ct-114124).
  // A backend from before that refuses the two fields: the stop is asked again without them.
  const from = deps.detectCurrentSessionId() ?? undefined;
  const me = from && run.subject_conversation_id
    ? await apiPost(deps, "/cli/sessions/state/get", { session: from, if_exists: true }, { read: true, exitOnError: false }).then((r) => r?.short_id ?? null, () => null)
    : null;
  const refused = cancelRefusal(run, me);
  if (refused) fail(refused);
  const body = { run_id: run._id, ...(from ? { from_session: from } : {}), ...(options.reason?.trim() ? { reason: options.reason.trim() } : {}), ...(options.then ? { then: options.then } : {}) };
  const cancel = (b: Record<string, unknown>) => apiPost(deps, "/cli/workflow-runs/cancel", b, { exitOnError: false });
  const result = await cancel(body)
    .catch((e: unknown) => (isOlderBackendRefusal(e) ? cancel({ run_id: run._id }) : Promise.reject(e))).catch((e: Error) =>
    fail(/no \/cli\/workflow-runs\/cancel route/.test(e.message) ? `${e.message} Stop it from the run's page on the web meanwhile.` : e.message),
  );
  // A runner on this machine stops now rather than at its next report.
  const { stopRunner } = await import("./runResume.js");
  await stopRunner(run._id, ref).catch(() => {});
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${c.green}ok${c.reset} cancelled ${ref}'s run ${fmt.muted(`(${run._id}, was ${run.status} at ${run.current_node_label ?? run.current_node_id ?? "its start"})`)}`);
}
