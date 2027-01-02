// The pool of flows a change can run through (docs/architecture/flows.md FL2):
// the flows the CLI ships, the repo's `.codecast/flows/*.cast`, and the flows
// published to the workspace's pool (/cli/workflows/pool), each read through
// the parser so its kind, its stations and its segments are what the runner
// would run. Pure but for reading the repo's files and writing published
// flows to this machine's cache.
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultFlowOf, foldFlow, flowPathWords, retiredFlowLine, type PoolFlowSummary } from "@codecast/shared/contracts/flowPool";
export { unretired } from "@codecast/shared/contracts/flowPool";
import { graphExtends, parseWorkflowSource, stationFileRefs, validateWorkflow, type ReadFile } from "./parser.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates.js";
import { decideStart, safeStartFacts } from "./startFacts.js";
import { DEFAULT_LINE_SLUG, DEFAULT_STEPS_LABEL } from "@codecast/shared/contracts/lineSlug";
import { optInRefusal } from "./namesTask.js";
import type { WorkflowGraph } from "./types.js";
import { defaultFlowsCache, writeTeamFlowIndex } from "./teamFlowIndex.js";

export type PoolWhere = "shipped" | "repo" | "pushed" | "team";

export type PoolFlow = PoolFlowSummary & {
  /** The session whose draft it is, while it is one. */
  draft: string | null;
  where: PoolWhere;
  file: string | null;
  errors: string[];
  /** Who published it, for a flow from the workspace's pool. */
  by?: string | null;
  /** The flow it extends (a variant), by slug. */
  extends: string | null;
  /** Where a pushed flow's runs read its graph (ct-70169): the library's current version or the checkout's file; null when it says neither. */
  runs_from?: "library" | "repo" | null;
};

/** A flow published to the workspace's pool, as /cli/workflows/pool returns it. */
export type PushedPoolRow = {
  _id: string;
  slug: string;
  name: string;
  source: string;
  workspace?: string | null;
  by?: string | null;
  mine?: boolean;
  /** workflows.updated_at: of two published under one name, the newer is the one a save pins (segmentDrift.ts). */
  updated_at?: number;
  /** workflows.runs_from (ct-70169). */
  runs_from?: "library" | "repo" | null;
  /** Each station's text as pushed (its own file's text, includes taken in). */
  nodes: Array<{ id: string; prompt?: string; script?: string }>;
  /** Where the graph and its station files sat in the publisher's checkout, repo-relative. */
  origin?: { file: string; files: Array<{ node: string; prompt?: string; script?: string }> } | null;
};

/**
 * A published flow on this machine: its source and each station's file
 * written under `cacheRoot/<row id>/` at the paths the publisher's checkout
 * held them, so the parser and the runner read it as they would read that
 * checkout. A path that would leave the directory is not written. Returns the
 * graph file.
 */
export function materializePushedFlow(row: PushedPoolRow, cacheRoot = defaultFlowsCache(), base?: PushedPoolRow): string {
  const dir = path.resolve(cacheRoot, row._id.replace(/[^\w-]/g, ""));
  const write = (rel: string, text: string): string | null => {
    const abs = path.resolve(dir, rel);
    if (!abs.startsWith(dir + path.sep)) return null;
    if (fs.existsSync(abs) && fs.readFileSync(abs, "utf-8") === text) return abs;
    // An older CLI wrote a base at its bare slug: a plain file where this one needs the base's station folder.
    if (fs.statSync(path.dirname(abs), { throwIfNoEntry: false })?.isFile()) fs.rmSync(path.dirname(abs));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    return abs;
  };
  const files = (r: PushedPoolRow, graphFile: string) => {
    const byId = new Map(r.nodes.map((n) => [n.id, n]));
    for (const f of r.origin?.files ?? []) {
      const n = byId.get(f.node);
      if (f.prompt && n?.prompt !== undefined) write(f.prompt, n.prompt);
      if (f.script && n?.script !== undefined) write(f.script, n.script);
    }
    // Each station's text also goes where the graph's own `@file` names it. A push from outside a checkout records no
    // files, and the row keeps an earlier push's list, so a station added since then had no file here and its session
    // read the bare reference as its brief (ct-110385).
    for (const ref of stationFileRefsOf(r.source)) {
      const text = byId.get(ref.node)?.[ref.field];
      if (text === undefined || text === `@${ref.rel}`) continue;
      write(path.relative(dir, path.resolve(path.dirname(graphFile), ref.rel)), text);
    }
  };
  const file = write(row.origin?.file ?? `${row.slug}.cast`, row.source) ?? write(`${row.slug}.cast`, row.source)!;
  // A variant's base sits where its `extends` reads it, with its stations' files, so the variant parses here.
  // A base named by slug sits beside it as `<slug>.cast`, where the parser looks for it: written as the bare slug, it
  // took the name of the base's own station folder (`change/fix.md`), and every pool read failed.
  const ext = graphExtendsOf(row.source);
  const baseFile = ext && /^[\w-]+$/.test(ext) ? `${ext}.cast` : ext;
  const baseAt = base && baseFile ? write(path.relative(dir, path.resolve(path.dirname(file), baseFile)), base.source) : null;
  if (base && baseAt) files(base, baseAt);
  files(row, file);
  return file;
}

/** The nearest `.codecast/flows` directory at or above `cwd`. */
export function repoFlowsDir(cwd: string): string | null {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const dir = path.join(d, ".codecast", "flows");
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    if (path.dirname(d) === d) return null;
  }
}

/**
 * The pool as this checkout sees it: the repo's flows first, then the shipped ones it does not override, then the
 * published ones (`pushed`) neither names, each slug once. A draft (an import its session has not made general yet)
 * is offered only to that session (`session`, its id or short id). Each flow is listed as a run here takes it, by the
 * checkout's `facts`: a direct repository's change shows its direct stages. The daemon reads them itself
 * (safeStartFactsAsync), since the default blocks on git.
 */
export function poolFlows(cwd: string, session?: string | null, published: ReadonlyArray<PushedPoolRow> = [], cacheRoot = defaultFlowsCache(), facts = safeStartFacts(cwd)): PoolFlow[] {
  const out: PoolFlow[] = [];
  // A run of a flow the library retired left a row of that name behind, which nothing shadows any more: it never joins.
  const pushed = published.filter((row) => !retiredFlowLine(row.slug));
  const dir = repoFlowsDir(cwd);
  const newest = new Map<string, PushedPoolRow>();
  for (const row of pushed) if (!newest.has(row.slug)) newest.set(row.slug, row);
  // Every team flow the shipped flows do not name is written and indexed before any flow is read, so a flow here (or
  // another team flow) can use one as a segment (teamFlowIndex.ts). One this checkout's `.codecast/flows` also names is
  // indexed too: the index is the machine's, and a daemon run anywhere reads it; the repo's own file still wins here,
  // because the parser reads the repo before the index (parser.ts resolveFlowSource).
  const team = [...newest.values()].filter((row) => row.source && !Object.prototype.hasOwnProperty.call(BUILTIN_WORKFLOW_TEMPLATES, row.slug));
  writeTeamFlowIndex(new Map(team.map((row) => [row.slug, materializePushedFlow(row, cacheRoot)] as const)), cacheRoot);
  const own = new Set<string>();
  if (dir) {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".cast")).sort()) {
      const slug = f.replace(/\.cast$/, "");
      own.add(slug);
      const file = path.join(dir, f);
      const flow = describeFlow(slug, fs.readFileSync(file, "utf-8"), "repo", file, dir, facts);
      if (flow.draft && !(session && (session.startsWith(flow.draft) || flow.draft.startsWith(session)))) continue;
      out.push(flow);
    }
  }
  for (const [slug, src] of Object.entries(BUILTIN_WORKFLOW_TEMPLATES)) {
    if (own.has(slug) || !joinsPool(slug, src)) continue;
    out.push(describeFlow(slug, src, "shipped", null, dir ?? undefined, facts));
  }
  const named = new Set(out.map((f) => f.slug));
  for (const row of pushed) {
    if (named.has(row.slug) || !row.source) continue;
    named.add(row.slug);
    const base = newest.get(extendsSlug(graphExtendsOf(row.source)) ?? "");
    const file = materializePushedFlow(row, cacheRoot, base);
    const where = row.workspace?.startsWith("team:") ? "team" : "pushed";
    out.push({ ...describeFlow(row.slug, row.source, where, file, undefined, facts), by: row.mine ? null : row.by ?? null, runs_from: row.runs_from ?? null });
  }
  return out;
}

/** Each flow in a pool that composes one of `slugs` (runs it as a segment, or extends it), with the ones it composes;
 *  flows named in `slugs` are left out, so a flow and the variant that extends it retire together. */
export function composersOf(pool: ReadonlyArray<PoolFlow>, slugs: ReadonlyArray<string>): Array<{ slug: string; composes: string[] }> {
  const named = new Set(slugs);
  return pool
    .filter((f) => !named.has(f.slug))
    .map((f) => ({ slug: f.slug, composes: slugs.filter((s) => f.uses.includes(s) || f.extends === s) }))
    .filter((c) => c.composes.length);
}

/**
 * Whether a graph is one of the pool's flows: it says what kind of flow it is
 * (`graph [kind=...]`), or it is codecast's own line. Other graphs (a probe, a
 * trial's copy, an old template) can still be run by name; they are not offered.
 */
export function joinsPool(slug: string, src: string): boolean {
  return slug === DEFAULT_LINE_SLUG || /graph\s*\[[^\]]*\bkind\s*=/.test(src);
}

/** One flow in the pool's terms, from its source. A flow that does not parse is listed with why. `facts`: the checkout's,
 *  which decide its start as a run there decides it (startFacts.ts). `read`: where the graph's files are read from when
 *  not the disk (the default branch's, repoFlowsReport.ts). */
export function describeFlow(slug: string, src: string, where: PoolWhere, file: string | null, dir?: string, facts: Record<string, string> = {}, read?: ReadFile): PoolFlow {
  let graph: WorkflowGraph;
  try {
    graph = decideStart(parseWorkflowSource(src, file ? path.dirname(file) : dir, read ? { read } : {}), facts);
  } catch (err) {
    return { slug, kind: "line", label: slug, description: null, takes: [], draft: null, where, file, extends: extendsSlug(graphExtendsOf(src)), stations: [], ends: [], uses: [], errors: [err instanceof Error ? err.message : String(err)] };
  }
  return {
    slug,
    kind: graph.kind ?? "line",
    // The shipped template's graph names no label; people read it as the Standard steps.
    label: graph.label ?? (slug === DEFAULT_LINE_SLUG ? DEFAULT_STEPS_LABEL : titleOf(slug)),
    description: graph.description ?? null,
    takes: graph.takes ?? ["task"],
    draft: graph.draft ?? null,
    where,
    file,
    extends: extendsSlug(graphExtendsOf(src)),
    ...foldFlow([...graph.nodes.values()], graph.edges),
    errors: [...validateWorkflow(graph), ...[optInRefusal(graph, src, facts)].filter((e) => e !== null)],
  };
}

/** A graph's `extends` as written, or undefined when it names none or does not parse. */
function graphExtendsOf(src: string): string | undefined {
  try { return graphExtends(src); } catch { return undefined; }
}

/** A source's station file references, none when it does not parse (the pool lists that flow with why). */
function stationFileRefsOf(src: string): ReturnType<typeof stationFileRefs> {
  try { return stationFileRefs(src); } catch { return []; }
}

/** The flow an `extends` path names, by slug: `agentwatch.cast` and `../line/agentwatch.cast` are `agentwatch`. */
export const extendsSlug = (ext: string | null | undefined): string | null => (ext ? path.basename(ext).replace(/\.cast$/, "") : null);

export const titleOf = (slug: string) => slug.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** The flow a nameless `cast flow run` sends a change through: the workspace's default (`default_flow` on its pool read)
 *  by the web's rule (defaultFlowOf), among the flows here that parse. Null when no flow here takes a session's change. */
export const workspaceDefaultFlow = (pool: ReadonlyArray<PoolFlow>, workspaceSlug: string | null | undefined): PoolFlow | null =>
  defaultFlowOf(pool.filter((f) => !f.errors.length && !f.draft), workspaceSlug);

/** One line for a flow: `check  segment  branch  Verify` style, for `cast flow ls`. */
export function flowLine(f: PoolFlow): string {
  const { path: main, side } = flowPathWords(f);
  const path = main || "(no stations)";
  return `${f.slug.padEnd(16)} ${(f.kind === "line" ? "flow" : f.kind).padEnd(8)} ${f.takes.join(",").padEnd(12)} ${path}${side ? `  (+${side} on side routes)` : ""}`;
}
