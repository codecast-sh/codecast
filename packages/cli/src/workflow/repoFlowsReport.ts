// This checkout's own flows, reported so the web's Ship picker shows what `cast flow run <slug>` runs here (convex
// repoFlows.ts, shared/contracts/repoFlows.ts): the `.codecast/flows` graphs poolFlows puts ahead of the shipped and
// published ones, parsed with `extends` expanded, under the checkout's git top level and the repository its origin
// names. Sent from the session-start reads (stableContext.ts) when they changed since this machine last sent this
// checkout's, and once a day regardless so the server knows the checkout is still there.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { writeFileAtomicAsync } from "../fsAtomic.js";
import { execFileAsync } from "../proc.js";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import type { DefaultBranchFlowsReport, RepoFlow, RepoFlowsReport } from "@codecast/shared/contracts/repoFlows";
import { flowGraphAttr, flowRunAttr } from "@codecast/shared/contracts/flowPool";
import { joinsPool, titleOf } from "./flowPool.js";
import { parseWorkflowSource, removedSteps, type ReadFile } from "./parser.js";
import { decideStart, defaultRefAsync, safeStartFacts, safeStartFactsAsync } from "./startFacts.js";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates.js";
import { codecastDir } from "../codecastDir.js";
import { defaultFlowsCache } from "./teamFlowIndex.js";
import { Parser, tokenize } from "./rawGraph.js";
import { flowSnapshot, snapshotEdge } from "./shippedFlows.js";

/** How often an unchanged checkout reports anyway (convex repoFlows.ts prunes one silent for two weeks). */
export const RESEND_MS = 24 * 60 * 60 * 1000;

/** The report for the checkout whose top level is `root`, or null when it has no origin remote to name its repository by.
 *  `facts` are read as a run reads them (from the default branch); a default branch whose files do not parse decides
 *  nothing here, and its runs refuse to start. */
export function repoFlowsReport(root: string, remote: string | null, facts = safeStartFacts(root)): RepoFlowsReport | null {
  const repository = repositoryKeyOfRemote(remote);
  if (!repository) return null;
  const checkout = fs.realpathSync(root);
  // A home-directory checkout must not expose CLI state. A checkout under the daemon's
  // run directory still owns its own files, like any other checkout.
  const config = realDirectory(codecastDir());
  const state = config && within(checkout, config) ? config : null;
  // A symlink in place of the cache cannot grant access to its target.
  const cache = realDirectory(defaultFlowsCache(), false);
  const folder = path.join(root, ".codecast", "flows");
  const dir = realDirectory(folder);
  const files = dir && within(checkout, dir) && !(state && within(state, dir))
    ? fs.readdirSync(dir).map((f) => path.join(folder, f)) : [];
  const flows = flowsOf(files, facts, checkoutReader(checkout, state, cache));
  return { root, repository, hash: hashOf({ root, repository, flows }), flows };
}

function within(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realDirectory(dir: string, follow = true): string | null {
  try {
    return (follow ? fs.statSync(dir) : fs.lstatSync(dir)).isDirectory() ? fs.realpathSync(dir) : null;
  } catch { return null; }
}

/** The report can include untracked files. Check every parser read, including bases, segments and includes.
 * An outside file stands for empty text so an include keeps the station that names it. */
function checkoutReader(root: string, state: string | null, cache: string | null): ReportReader {
  return (file) => {
    try {
      const real = fs.realpathSync(file);
      const local = within(root, real) && !(state && within(state, real));
      if (!local && !(cache && within(cache, real))) return undefined;
      const named = fs.lstatSync(real);
      if (!named.isFile()) return null;
      const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        // A directory on the way to the file could have changed between resolution and open.
        const opened = fs.fstatSync(fd);
        if (opened.dev !== named.dev || opened.ino !== named.ino || fs.realpathSync(real) !== real) return null;
        return fs.readFileSync(fd, "utf8");
      } finally { fs.closeSync(fd); }
    } catch { return null; }
  };
}

/** A base or segment outside the checkout cannot supply steps. Keep the ones declared here. */
function localSteps(slug: string, src: string): RepoFlow | null {
  try {
    const raw = new Parser(tokenize(src)).parseRaw();
    const removed = removedSteps(raw);
    const nodes = [...raw.nodes].filter(([id]) => !removed.has(id)).map(([id, attrs]) => {
      const { label, type, shape } = Parser.buildNode(id, attrs);
      return { id, label, type, shape };
    });
    const edges = raw.edges.filter((e) => !removed.has(e.from) && !removed.has(e.to)).map(snapshotEdge);
    return { ...namedOnly(slug, src), name: raw.name, nodes, edges };
  } catch { return null; }
}

const hashOf = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);

// A file can be absent (null) or outside the report's scope (undefined).
type ReportReader = (file: string) => string | null | undefined;

/** The flows a `.codecast/flows` of these files gives, then the shipped ones `facts` decide another way. */
function flowsOf(files: string[], facts: Record<string, string>, source: ReportReader, undrawn?: typeof namedOnly): RepoFlow[] {
  const flows: RepoFlow[] = [];
  let blocked = false;
  const read: ReadFile = (file) => {
    const text = source(file);
    if (text !== undefined) return text;
    blocked = true;
    return "";
  };
  for (const file of files.filter((f) => f.endsWith(".cast")).sort()) {
    blocked = false;
    const src = source(file);
    // A draft is its session's alone (poolFlows).
    if (src == null || flowGraphAttr(src, "draft")) continue;
    let snap: ReturnType<typeof flowSnapshot>;
    const slug = path.basename(file, ".cast");
    // A graph that does not parse has nothing to draw: `undrawn` says what stands for it.
    try { snap = flowSnapshot(slug, src, "repo", file, facts, { words: true, read }); } catch {
      const fallback = blocked ? localSteps(slug, src) : undrawn?.(slug, src);
      if (fallback) flows.push(fallback);
      continue;
    }
    if (!snap.nodes.length) continue;
    flows.push({ slug: snap.slug, name: snap.name, kind: snap.kind, label: snap.label, description: snap.description, takes: snap.takes, nodes: snap.nodes as RepoFlow["nodes"], edges: snap.edges, ...(snap.extends && snap.extends !== snap.slug ? { base: snap.extends } : {}), ...(snap.cut ? { facts: { ship_mode: facts.ship_mode } } : {}) });
  }
  // A shipped flow whose start this checkout decides another way (its ship mode) runs here as that path alone: the
  // picker shows it so, marked as the library's own (web flowPool buildPool).
  for (const [slug, src] of Object.entries(BUILTIN_WORKFLOW_TEMPLATES)) {
    if (flows.some((f) => f.slug === slug) || !joinsPool(slug, src)) continue;
    const graph = parseWorkflowSource(src, undefined, { read });
    if (decideStart(graph, facts) === graph) continue;
    const snap = flowSnapshot(slug, src, "repo", null, facts, { read });
    flows.push({ slug: snap.slug, name: snap.name, kind: snap.kind, label: snap.label, description: snap.description, takes: snap.takes, nodes: snap.nodes as RepoFlow["nodes"], edges: snap.edges, decided_from: slug, facts: { ship_mode: facts.ship_mode } });
  }
  return flows;
}

/** A flow by name alone, for one whose graph the commit does not hold whole (it is built on a flow the team published):
 *  the repository runs its own all the same, never the shipped one of that name. What it takes, when it does not say, is
 *  what the shipped flow it stands in for takes. */
function namedOnly(slug: string, src: string): RepoFlow {
  const shipped = Object.prototype.hasOwnProperty.call(BUILTIN_WORKFLOW_TEMPLATES, slug) ? BUILTIN_WORKFLOW_TEMPLATES[slug] : null;
  const takes = flowRunAttr(src, "takes") ?? flowGraphAttr(shipped, "takes") ?? "task";
  return {
    slug, name: slug, kind: flowRunAttr(src, "kind") === "segment" ? "segment" : "line", label: flowGraphAttr(src, "label") ?? titleOf(slug),
    description: flowGraphAttr(src, "description"), takes: takes.split(/[\s,]+/).filter(Boolean), nodes: [], edges: [],
  };
}

/** Rounds of reads a graph's files may take: each finds what the last one's files name. */
const READ_ROUNDS = 12;
/** Git's mode of a symbolic link, and how many one path may lead through. */
const SYMLINK = "120000";
const MAX_LINKS = 5;

/**
 * The flows the default branch holds, whatever this checkout stands on: what a workspace's pages show for the
 * repository, since a checkout left behind main reports its own old graph. Read at `commit` through git, with the
 * time of the commit that last touched them, by which the server keeps the newest of what a repository's machines report. Null when a read fails:
 * half a flow is never reported.
 *
 * Whoever may read the repository's row reads what this sends, so every word comes from the commit: a path that leads
 * out of the repository, or to a file git does not hold there, is a file that is not there. A flow made of one the team
 * published, which only this machine's cache holds, is reported by name, with no steps, for the same reason.
 */
export async function defaultBranchFlows(root: string, remote: string | null, commit: string): Promise<DefaultBranchFlowsReport | null> {
  const repository = repositoryKeyOfRemote(remote);
  // The whole tree's paths, so a file that is not there is told from one git could not read.
  const tree = await gitRaw(root, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (!repository || tree === null) return null;
  // `<mode> blob <id>\t<path>`; another repository's commit (a submodule) is no file of this one.
  const tracked = new Map(tree.split("\0").map((l) => l.match(/^(\d+) blob \S+\t([^]+)$/)).filter((m) => m !== null).map((m) => [m[2], m[1]]));
  const relOf = (abs: string) => path.relative(root, abs).split(path.sep).join("/");
  const texts = new Map<string, string>();
  const wanted = new Set<string>();
  // Every path the flows are read from, present or not, and the folders that decide which there are and their start.
  const inputs = new Set([".codecast", ".github/workflows"]);
  const readAt = (abs: string, links: number): string | null => {
    const rel = relOf(abs);
    if (!within(root, abs)) return null;
    inputs.add(rel);
    if (!tracked.has(rel)) return null;
    const text = texts.get(rel);
    if (text === undefined) wanted.add(rel);
    // Git holds a link as the path it leads to: followed inside the commit, never on this disk.
    if (text !== undefined && tracked.get(rel) === SYMLINK) return links ? readAt(path.resolve(path.dirname(abs), text), links - 1) : null;
    return text ?? null;
  };
  const read: ReadFile = (abs) => readAt(abs, MAX_LINKS);
  const files = [...tracked.keys()].filter((f) => /^\.codecast\/flows\/[^/]+\.cast$/.test(f)).map((f) => path.join(root, f));
  const facts = await safeStartFactsAsync(root);
  // The parser reads synchronously: each pass names the files it lacks, git fetches them, and the next pass reads on.
  for (let round = 0; round < READ_ROUNDS; round++) {
    const flows = flowsOf(files, facts, read, namedOnly);
    if (!wanted.size) {
      const at = await lastTouched(root, commit, [...inputs]);
      return at && { root, repository, hash: hashOf({ repository, flows }), ...at, flows };
    }
    const got = await Promise.all([...wanted].map(async (rel) => [rel, await gitRaw(root, ["show", `${commit}:${rel}`])] as const));
    wanted.clear();
    for (const [rel, text] of got) {
      if (text === null) return null;
      texts.set(rel, text);
    }
  }
  return null;
}

/** The commit that last touched any of these paths, by its time (ms) and how many commits lead to it: the state the flows
 *  are in. A revert is a touch, so it stands over the state it undid. Zeros when none ever did; null when a read fails, or
 *  when a shallow clone's history is cut at that commit: every path reads as touched there, whenever it really was. */
async function lastTouched(root: string, commit: string, paths: string[]): Promise<{ committed_at: number; position: number } | null> {
  const log = await gitRaw(root, ["--literal-pathspecs", "log", "-1", "--format=%H %ct %P", commit, "--", ...paths]);
  if (log === null) return null;
  const [sha, at, parent] = log.trim().split(" ");
  if (!sha) return { committed_at: 0, position: 0 };
  if (!parent && (await gitOut(root, ["rev-parse", "--is-shallow-repository"])) !== "false") return null;
  const position = Number(await gitOut(root, ["rev-list", "--count", sha]));
  return position ? { committed_at: Number(at) * 1000, position } : null;
}

/** A git read's whole output, or null when it failed. */
async function gitRaw(cwd: string, args: string[]): Promise<string | null> {
  try {
    return String((await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 })).stdout);
  } catch {
    return null;
  }
}

/** One git read, without holding the event loop: this runs in the daemon's warmer too. */
async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  return (await gitRaw(cwd, args))?.trim() || null;
}

/**
 * Send the checkout's report when it differs from what this machine last sent for it, or that was over a day ago
 * (`cacheDir` holds the hash, its mtime when it was sent). A checkout with no flows reports that too, so the picker
 * shows it none rather than another worktree's.
 */
export async function reportRepoFlows(cwd: string, post: (report: RepoFlowsReport) => Promise<boolean>, cacheDir: string, now = Date.now()): Promise<"sent" | "unchanged" | "skipped"> {
  const root = await gitOut(cwd, ["rev-parse", "--show-toplevel"]);
  const report = root ? repoFlowsReport(root, await gitOut(root, ["remote", "get-url", "origin"]), await safeStartFactsAsync(root)) : null;
  if (!report) return "skipped";
  const mark = path.join(cacheDir, `${createHash("sha256").update(report.root).digest("hex").slice(0, 16)}.hash`);
  let same = false;
  try {
    same = await fs.promises.readFile(mark, "utf8") === report.hash;
    if (same && now - (await fs.promises.stat(mark)).mtimeMs < RESEND_MS) return "unchanged";
  } catch { /* never sent */ }
  if (!(await post(report))) return "skipped";
  if (same) {
    const sent = new Date();
    await fs.promises.utimes(mark, sent, sent);
  } else {
    await fs.promises.mkdir(cacheDir, { recursive: true });
    await writeFileAtomicAsync(mark, report.hash);
  }
  return "sent";
}

/**
 * Send the default branch's flows (defaultBranchFlows) when they changed since this machine last sent them, or a day
 * ago. Every worktree of a clone shares its remote refs, so the mark is the clone's, and it holds the commit read: a
 * session start on a main that has not moved costs three git reads.
 */
export async function reportDefaultBranchFlows(cwd: string, post: (report: DefaultBranchFlowsReport) => Promise<boolean>, cacheDir: string, now = Date.now()): Promise<"sent" | "unchanged" | "skipped"> {
  const root = await gitOut(cwd, ["rev-parse", "--show-toplevel"]);
  const common = root && (await gitOut(root, ["rev-parse", "--git-common-dir"]));
  const ref = root && (await defaultRefAsync(root));
  const commit = ref && (await gitOut(root!, ["rev-parse", `${ref}^{commit}`]));
  if (!root || !common || !commit) return "skipped";
  const file = path.join(cacheDir, `${hashOf(path.resolve(root, common))}.main`);
  let mark: { commit?: string; hash?: string; at?: number; sent?: number } = {};
  try { mark = JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { /* never sent */ }
  const fresh = now - (mark.sent ?? 0) < RESEND_MS;
  if (fresh && mark.commit === commit) return "unchanged";
  const report = await defaultBranchFlows(root, await gitOut(root, ["remote", "get-url", "origin"]), commit);
  if (!report) return "skipped";
  // The same flows after a change and its revert are a newer state, which the server must hear of: a machine still
  // on the change would otherwise put it back.
  const same = fresh && mark.hash === report.hash && mark.at === report.committed_at;
  if (!same && !(await post(report))) return "skipped";
  await fs.promises.mkdir(cacheDir, { recursive: true });
  await writeFileAtomicAsync(file, JSON.stringify({ commit, hash: report.hash, at: report.committed_at, sent: same ? mark.sent : now }));
  return same ? "unchanged" : "sent";
}
