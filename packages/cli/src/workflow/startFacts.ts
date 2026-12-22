// What a run knows of its repository before any station runs (flows.md FL4), and the start a flow routes on it.
// `ship_mode` says how the repository lands a change: "direct" straight onto its default branch with no pull request,
// "pr" (the default) through one. It is read from the default branch as origin has it, never from a working tree: a
// change cannot pick its own way past pull request, CI and the person's card by editing the files that say so. The
// library change flow's start routes on it, and that start is decided before the run, so the run carries, and its
// card draws, only the path it takes.
import { execFileAsync, spawnSync } from "../proc.js";
import { autonomyOn } from "@codecast/shared/contracts/roleAutonomy";
import { parseCondition, evalCondition } from "./condition.js";
import { parseWorkflowSource } from "./parser.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates.js";
import type { WorkflowEdge, WorkflowGraph } from "./types.js";

/** The facts a start may be decided on, each with the values it takes: a condition over anything else is the run's. */
export const START_FACTS: Record<string, readonly string[]> = { ship_mode: ["pr", "direct"] };

/** The repository's own files on its default branch cannot be read as written: the run stops rather than guess. */
export class StartFactsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartFactsError";
  }
}

/**
 * How a repository lands a change. Straight to the default branch only when the default branch says
 * `[ship] mode = "direct"`, and either runs no CI on GitHub or names the ship command that lands on it
 * (`[line.commands] ship`, such as `cast ship land`, which runs the lease, the rebase and the before-merge steps). A repository with CI workflows and no ship command
 * lands by pull request on green whatever its mode says, since its mode there is only how `cast ship checkout`
 * pushes, not a promise that something checks what lands.
 */
export function shipModeOf(declared: string | undefined, hasCi: boolean, shipCommand = ""): "pr" | "direct" {
  return declared === "direct" && (!hasCi || shipCommand.trim() !== "") ? "direct" : "pr";
}

function git(cwd: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? String(r.stdout) : null;
}

async function gitAsync(cwd: string, args: string[]): Promise<string | null> {
  try {
    return String((await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8" })).stdout);
  } catch {
    return null;
  }
}

/** The default branch of a checkout as origin has it (defaultRef), without blocking. */
export async function defaultRefAsync(cwd: string): Promise<string | null> {
  const reads = defaultRef();
  let step = reads.next();
  while (!step.done) step = reads.next(await gitAsync(cwd, step.value));
  return step.value;
}

/** Yields each git read it needs and takes its output back, so one set of rules serves a caller that may block
 *  (startFacts) and the daemon, whose loop must not (safeStartFactsAsync). */
type GitReads<T> = Generator<string[], T, string | null>;

/** The default branch as origin has it (origin/HEAD, else origin/main), or null when this checkout has neither. */
function* defaultRef(): GitReads<string | null> {
  const head = (yield ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])?.trim();
  const ref = head || "origin/main";
  return (yield ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) ? ref : null;
}

const isTable = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * The strings a run needs from one table of a TOML file on the default branch, read past everything else: a key a
 * newer cast writes elsewhere in the file never stops a run here. Null when the file is not there. Throws
 * StartFactsError when the file is not TOML, or the table or a key it needs is not what it must be.
 */
function* readTable(ref: string, rel: string, table: string[], keys: string[], allowed: (key: string, v: string) => boolean = () => true): GitReads<Record<string, string> | null> {
  const where = `${ref}:${rel}`;
  const text = yield ["show", where];
  if (text === null) return null;
  const refuse = (why: string) => new StartFactsError(`${where}: ${why}: fix it on ${ref.replace(/^origin\//, "")} before shipping from here`);
  let at: unknown;
  try {
    at = Bun.TOML.parse(text);
  } catch (err) {
    throw refuse(`invalid TOML (${err instanceof Error ? err.message : String(err)})`);
  }
  for (const part of table) {
    if (!isTable(at)) throw refuse(`[${table.join(".")}] must be a table`);
    at = (at as Record<string, unknown>)[part];
    if (at === undefined) return {};
  }
  if (!isTable(at)) throw refuse(`[${table.join(".")}] must be a table`);
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = at[k];
    if (v === undefined) continue;
    if (typeof v !== "string" || !allowed(k, v)) throw refuse(`[${table.join(".")}] ${k} = ${JSON.stringify(v)} is not one this cast can ship by`);
    out[k] = v;
  }
  return out;
}

function* readFacts(): GitReads<Record<string, string>> {
  const ref = yield* defaultRef();
  if (!ref) return { ship_mode: "pr" };
  const declared = (yield* readTable(ref, ".codecast/workspace.toml", ["ship"], ["mode"], (_k, v) => v === "pr" || v === "direct"))?.mode;
  if (declared !== "direct") return { ship_mode: "pr" };
  const workflows = (yield ["ls-tree", "--name-only", `${ref}:.github/workflows`]) ?? "";
  const commands = (yield* readTable(ref, ".codecast/line.toml", ["line", "commands"], ["check", "ship"])) ?? {};
  const mode = shipModeOf(declared, workflows.split("\n").some((f) => /\.ya?ml$/.test(f.trim())), commands.ship ?? "");
  if (mode === "pr") return { ship_mode: "pr" };
  return { ship_mode: "direct", land_check: commands.check?.trim() ?? "", land_ship: commands.ship?.trim() ?? "" };
}

/**
 * The facts a checkout gives a run whose start routes on them, read from its default branch. One it cannot read (no
 * origin, no default branch) is a pull request repository. A direct one also carries the check and ship commands its
 * default branch's line profile names (`land_check`, `land_ship`), which the run uses in place of the working tree's.
 * Only `[ship] mode` and `[line.commands]` are read; a StartFactsError says one of those cannot be.
 */
export function startFacts(cwd: string): Record<string, string> {
  const reads = readFacts();
  let step = reads.next();
  while (!step.done) step = reads.next(git(cwd, step.value));
  return step.value;
}

/**
 * The facts a run of this graph starts with: none unless its start routes on one, so a flow that never asks how the
 * repository lands never reads the files that say so (and a key it cannot read there stops only the flows that do).
 */
export function factsFor(graph: WorkflowGraph, cwd: string): Record<string, string> {
  // A graph already decided (cast workflow run pushed the cut) keeps its start edge's condition, so it reads them too.
  const start = startOf(graph);
  return start && graph.edges.some((e) => e.from === start.id && e.condition && readsOnlyFacts(e.condition)) ? startFacts(cwd) : {};
}

/** The facts for a view that draws a flow (the picker, `cast flow ls`): one the files cannot say decides nothing. */
export function safeStartFacts(cwd: string): Record<string, string> {
  try {
    return startFacts(cwd);
  } catch (err) {
    if (err instanceof StartFactsError) return {};
    throw err;
  }
}

/** safeStartFacts for the daemon: each git read waits off the event loop. On a loaded machine one takes seconds, and
 *  the daemon asks for every folder it keeps warm. */
export async function safeStartFactsAsync(cwd: string): Promise<Record<string, string>> {
  try {
    const reads = readFacts();
    let step = reads.next();
    while (!step.done) step = reads.next(await gitAsync(cwd, step.value));
    return step.value;
  } catch (err) {
    if (err instanceof StartFactsError) return {};
    throw err;
  }
}

/**
 * A direct run checks and lands with its default branch's own commands, never ones the change wrote: a change that
 * set `ship = "git push ..."` would land itself unreviewed. Applied wherever the runner reads the line profile.
 */
export function pinDirectCommands(context: Record<string, string>): void {
  if (context["ship_mode"] !== "direct") return;
  context["line.commands.check"] = context["land_check"] ?? "";
  context["line.commands.ship"] = context["land_ship"] ?? "";
}

/**
 * Whether a resumed run holds the facts the start it kept went on. A run resumed from its row alone (no checkpoint on
 * this machine) saved none, and a direct run without them would check and land with the working tree's commands.
 */
export function holdsItsFacts(graph: WorkflowGraph, context: Record<string, string>): boolean {
  const start = startOf(graph);
  const out = start ? graph.edges.filter((e) => e.from === start.id) : [];
  return !(out.length === 1 && out[0].condition && readsOnlyFacts(out[0].condition) && !evalCondition(out[0].condition, context));
}

/** Whether a condition reads only start facts, each compared with = or != to one of its own values. */
function readsOnlyFacts(condition: string): boolean {
  const walk = (n: any): boolean => {
    if (n.kind === "or" || n.kind === "and") return walk(n.left) && walk(n.right);
    if (n.kind === "not") return walk(n.inner);
    if (n.kind !== "cmp" || (n.op !== "=" && n.op !== "!=") || n.left.quoted) return false;
    return START_FACTS[n.left.text]?.includes(n.right.text) ?? false;
  };
  try {
    return walk(parseCondition(condition));
  } catch {
    return false;
  }
}

/** The start edge a run takes, as the runner picks it (resolveNextNode): the first condition that holds, else an edge with none. */
function taken(edges: WorkflowEdge[], context: Record<string, string>): WorkflowEdge | undefined {
  const sorted = [...edges].sort((a, b) => (b.weight || 0) - (a.weight || 0));
  return sorted.find((e) => e.condition && evalCondition(e.condition, context)) ?? sorted.find((e) => !e.condition);
}

const startOf = (graph: WorkflowGraph) => [...graph.nodes.values()].find((n) => n.type === "start");

/** What a start edge leads to, the start included. */
function reach(graph: WorkflowGraph, edges: WorkflowEdge[], from: string): Set<string> {
  const kept = new Set([from]);
  for (let frontier = [from]; frontier.length; ) {
    frontier = edges.filter((e) => frontier.includes(e.from) && !kept.has(e.to)).map((e) => e.to);
    frontier.forEach((id) => kept.add(id));
  }
  return kept;
}

/** The graph with its start sent one way only: that edge, and what it reaches. */
function cutTo(graph: WorkflowGraph, startId: string, edge: WorkflowEdge): WorkflowGraph {
  const edges = graph.edges.filter((e) => e.from !== startId || e === edge);
  const kept = reach(graph, edges, startId);
  return { ...graph, nodes: new Map([...graph.nodes].filter(([id]) => kept.has(id))), edges: edges.filter((e) => kept.has(e.from) && kept.has(e.to)) };
}

/** A start that routes only on start facts: its edges, and the one a run with no facts takes. */
function decidable(graph: WorkflowGraph): { start: string; out: WorkflowEdge[]; plain: WorkflowEdge | undefined } | null {
  const start = startOf(graph);
  const out = start ? graph.edges.filter((e) => e.from === start.id) : [];
  if (out.length < 2 || !out.every((e) => !e.condition || readsOnlyFacts(e.condition))) return null;
  return { start: start!.id, out, plain: taken(out, {}) };
}

/**
 * The graph a run in this checkout carries: when the facts send the start another way than a run without them goes,
 * only that way and what it reaches; otherwise the graph as it is, so a flow these facts leave alone stays the
 * library's own (its hash, its card).
 */
export function decideStart(graph: WorkflowGraph, facts: Record<string, string>): WorkflowGraph {
  const d = decidable(graph);
  const edge = d ? taken(d.out, facts) : undefined;
  return d && edge && edge !== d.plain ? cutTo(graph, d.start, edge) : graph;
}

/**
 * A resumed run keeps the start it took, read from where it stands: the one start edge that reaches that station.
 * The checkout's facts now are never read again, so a pull request run parked at a wait resumes on the graph it ran.
 */
export function keepStart(graph: WorkflowGraph, at: string | null | undefined): WorkflowGraph {
  const d = decidable(graph);
  if (!d || !at) return graph;
  const ways = d.out.filter((e) => reach(graph, graph.edges.filter((x) => x.from !== d.start || x === e), d.start).has(at));
  return ways.length === 1 && ways[0] !== d.plain ? cutTo(graph, d.start, ways[0]) : graph;
}

const topOf = (id: string) => id.split("__")[0];

/**
 * The graph a run carries, or why it cannot start. On a resume it keeps the start the run took (keepStart). Otherwise
 * the facts decide it, and a flow that extends a library flow may not lose a station of its own that way: a station
 * a variant hung on the path the facts leave (`cast flow edit change add lint --after pr`) would never run, so the
 * run refuses and names it.
 */
export function runGraph(graph: WorkflowGraph, facts: Record<string, string>, opts: { resumeAt?: string | null } = {}): WorkflowGraph {
  if ("resumeAt" in opts) return keepStart(graph, opts.resumeAt);
  const decided = decideStart(graph, facts);
  if (decided === graph) return graph;
  const src = Object.prototype.hasOwnProperty.call(BUILTIN_WORKFLOW_TEMPLATES, graph.name) ? BUILTIN_WORKFLOW_TEMPLATES[graph.name] : null;
  const own = src ? new Set([...parseWorkflowSource(src).nodes.keys()].map(topOf)) : null;
  const lost = own ? [...new Set([...graph.nodes.keys()].filter((id) => !decided.nodes.has(id)).map(topOf))].filter((id) => !own.has(id)) : [];
  if (lost.length) {
    const names = lost.map((id) => `${graph.nodes.get(id)?.label ?? id} (${id})`).join(", ");
    throw new StartFactsError(`This repository ships straight to its default branch, so its ${graph.name} flow takes the path with no pull request, and ${names} ${lost.length === 1 ? "hangs" : "hang"} only on the pull request path, where ${lost.length === 1 ? "it" : "they"} would never run. Place ${lost.length === 1 ? "it" : "them"} on the direct path too, after its Check or Review (cast flow edit ${graph.name} add <station> --after direct_review), or take ${lost.length === 1 ? "it" : "them"} out.`);
  }
  return decided;
}

/**
 * The stations only one start edge reaches, for each start edge with a label (the change flow's "straight to main"):
 * a flow whose start routes on facts holds two paths, and a list of its stations names each apart.
 */
export function startPaths(graph: WorkflowGraph): Array<{ label: string; ids: Set<string> }> {
  const start = startOf(graph);
  const out = start ? graph.edges.filter((e) => e.from === start.id) : [];
  if (out.length < 2) return [];
  const via = (e: WorkflowEdge) => new Set([...reach(graph, graph.edges.filter((x) => x.from !== start!.id || x === e), start!.id)].map(topOf));
  const reached = out.map(via);
  return out.flatMap((e, i) => (e.label ? [{ label: e.label, ids: new Set([...reached[i]].filter((id) => id !== start!.id && !reached.some((r, j) => j !== i && r.has(id)))) }] : []));
}

/** The reviewer of the path a graph runs: Review on the pull request path, else the direct path's. */
export function reviewNodeOf(graph: WorkflowGraph): string | undefined {
  return ["review", "direct_review"].find((id) => graph.nodes.has(id));
}

/** Why a role's own session may not start a flow that has a review station (`reviewId`), or null: its switch is off. */
export function roleStartRefusal(role: { name?: string; handle?: string; trust?: any; starts_on_its_own?: boolean } | null | undefined, reviewId: string | undefined): string | null {
  return !reviewId || !role || (role.starts_on_its_own ?? autonomyOn(role.trust)) ? null
    : `${role.name} (@${role.handle}) does not start work on its own, so it does not run the line; say in one line that this needs running and recommend it`;
}

/** `cast workflow run`'s graph: the repository's default branch decides the start before the push, so the run's card
 *  draws the path it takes; with the review station of that path (a direct repository's is the direct path's). A
 *  start the facts cannot decide prints why and exits. */
export function startGraphOrExit(source: string, dir: string | undefined, cwd: string): { graph: WorkflowGraph; reviewId: string | undefined } {
  try {
    const parsed = parseWorkflowSource(source, dir);
    const graph = runGraph(parsed, factsFor(parsed, cwd));
    return { graph, reviewId: reviewNodeOf(graph) };
  } catch (err) {
    if (!(err instanceof StartFactsError)) throw err;
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
