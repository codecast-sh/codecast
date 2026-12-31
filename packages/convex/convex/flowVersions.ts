// Flows live in the library (ct-70169): a flow whose runs read the library
// (`workflows.runs_from = "library"`) runs its current version on every
// machine, whatever any checkout's file says, and each run records the
// versions it executes. The row is the current version; every change to it
// is a version with its content (workflow_versions.snapshot), so a run
// reads exactly what it started on and a bad edit is undone in one step.
//
//   - A library flow changes only on a save: `cast flow save` / `cast flow
//     publish`, `cast workflow push` (the Flows page's step edit), the web's
//     edit, a session's Save, a restore. A run's own push of its file
//     (`cast workflow run <file>`, the daemon's publish-on-read) leaves it
//     (workflows.upsertWorkflowFor).
//   - A variant's base (`extends`) is the base flow's current version at the
//     run's start, so an edit to the spine reaches its variants.
//   - A segment (`flow="<slug>"`) the workspace published is pinned at the
//     save: each version names the segment versions current then (segments),
//     a run records them after the flow and its bases, and its runner reads
//     each segment from there on any machine. A segment nobody published
//     (shipped, or only in a repo) resolves on the host as before (cli
//     parser.ts resolveFlowSource).
//   - `runs_from = "repo"` pins a flow to its checkout's file; unset is the
//     resolution from before the library, byte for byte (cli daemonGraph.ts).
//   - A teammate's own copy of a flow their team keeps in the library (unset:
//     neither in the library nor pinned to its checkout) stands in for the
//     team's flow when its daemon runs it: such a run records the team's
//     versions (teamLibraryFlowFor, workflow_runs.createFromCli, sd-6638).
import { ConvexError, v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { flowGraphAttr, flowSegmentSlugs, publishableFlowSource } from "@codecast/shared/contracts/flowPool";
import { parseWorkspaceKey, workspaceGrantsAccess } from "./lib/access";
import { recordGraphVersion, type SegmentPins } from "./workflows";
import { LIBRARY_LINE, graphOfVersion, holdsGraph, libraryVersionOf, newestOfLine, nextSeq, placeLine, versionToPin } from "./lib/runGraph";
import { extendsFile, isExtendsPath } from "./lib/flowRoute";
import { flowBySlug, holdsFlow } from "./lib/flowOwner";
import { isTeamAdmin } from "./privacy";
import { userCanAccessRole } from "./lib/orgAccess";

type Snapshot = NonNullable<Doc<"workflow_versions">["snapshot"]>;

/** A version past this is refused, under Convex's 1 MiB document cap. */
export const SNAPSHOT_MAX_BYTES = 900_000;

/** The row as one version's content. */
export function snapshotOfRow(row: Doc<"workflows">): Snapshot {
  return {
    name: row.name,
    ...(row.label ? { label: row.label } : {}),
    ...(row.goal ? { goal: row.goal } : {}),
    source: row.source ?? "",
    nodes: row.nodes,
    edges: row.edges,
    file: row.origin?.file || `${row.slug}.cast`,
    files: row.origin?.files ?? [],
  };
}

/** A content hash for a version no parser hashed (the web's edit): FNV-1a over its content, 16 hex digits. */
export function contentHash(s: Snapshot): string {
  return textHash(JSON.stringify([s.source, s.nodes, s.edges, s.files]));
}

function textHash(text: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x811c9dc5) >>> 0;
  }
  return "w" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(7, "0").slice(0, 7);
}

/** A graph's content, kept once per row per content (workflow_version_graphs): the versions that pushed it share the row. */
async function keptGraph(ctx: any, workflowId: Id<"workflows">, snapshot: Snapshot): Promise<Id<"workflow_version_graphs">> {
  const key = textHash(JSON.stringify(snapshot));
  const kept = await ctx.db.query("workflow_version_graphs").withIndex("by_workflow_key", (q: any) => q.eq("workflow_id", workflowId).eq("key", key)).first();
  return kept?._id ?? await ctx.db.insert("workflow_version_graphs", { workflow_id: workflowId, key, snapshot });
}

/**
 * A version of the row as it now stands, when its graph moved: with its
 * content for a library flow (a run reads it, a restore writes it back);
 * otherwise with its graph kept apart (workflow_version_graphs), which only the
 * run that pins it reads (lib/runGraph.ts). `origin` is what a push from a file
 * says; a write with none (the web's, a shipped template's) is hashed by
 * content and has no line. Returns the version recorded, which the row now
 * stands at, except after a web settings edit (`keepFile`) of a row that
 * stands at a file's version.
 */
export async function recordWorkflowVersion(ctx: any, workflowId: Id<"workflows">, userId: Id<"users">, origin: { graph_hash: string; nodes: Array<{ id: string; h: string }>; device_id?: string; root?: string; file?: string; files?: Snapshot["files"] } | undefined, now = Date.now(), keepFile = false) {
  const row: Doc<"workflows"> | null = await ctx.db.get(workflowId);
  if (!row) return null;
  if (row.runs_from !== "library") {
    // The push's own file, never the origin an earlier push from another checkout left on the row.
    const snapshot: Snapshot = { ...snapshotOfRow(row), file: origin?.file || `${row.slug}.cast`, files: origin?.files ?? [], ...(row.model_stylesheet ? { model_stylesheet: row.model_stylesheet } : {}) };
    const pushed_from = origin?.device_id && origin.root ? { device_id: origin.device_id, root: origin.root } : undefined;
    const graph = JSON.stringify(snapshot).length <= SNAPSHOT_MAX_BYTES ? () => keptGraph(ctx, workflowId, snapshot) : undefined;
    const recorded = await recordGraphVersion(ctx, workflowId, userId, origin ?? { graph_hash: contentHash(snapshot), nodes: [] }, now, undefined, { ...(pushed_from ? { line: placeLine(pushed_from), pushed_from } : {}), graph });
    // A web settings edit never detaches a flow from its file: the row keeps standing at the file's version, which
    // carries the checkout its runs read. A push from no file (a CLI's shipped template) stands where it pushed.
    if (keepFile && !pushed_from && (await standsOnFile(ctx, row))) return recorded;
    return await standAt(ctx, row, recorded);
  }
  const snapshot = snapshotOfRow(row);
  if (JSON.stringify(snapshot).length > SNAPSHOT_MAX_BYTES) throw new ConvexError(`${row.slug} is too big to keep as a library version (over ${SNAPSHOT_MAX_BYTES} bytes)`);
  const segments = await segmentPins(ctx, row, snapshot.source);
  return await standAt(ctx, row, await recordGraphVersion(ctx, workflowId, userId, origin ?? { graph_hash: contentHash(snapshot), nodes: [] }, now, snapshot, { line: LIBRARY_LINE, segments }));
}

/**
 * Each segment a library flow's source composes that its workspace published, at the version a run starting now would
 * read (a library flow's current version, a published one's standing version, the graph the pool serves): what a save
 * pins. A segment pinned to its repo (`runs_from = "repo"`) is the checkout's file, so it is never pinned.
 */
async function segmentPins(ctx: any, row: Doc<"workflows">, source: string): Promise<SegmentPins> {
  const out: SegmentPins = [];
  for (const slug of flowSegmentSlugs(source)) {
    if (slug === row.slug) continue;
    const seg = await publishedSegment(ctx, row, slug);
    const ver = seg ? await versionToPin(ctx, seg._id) : null;
    if (seg && ver && holdsGraph(ver)) out.push({ slug, workflow_id: seg._id, version_id: ver._id });
  }
  return out;
}

/** The flow a slug names as a row's segment: the owner's library flow, else the workspace's library flow, else the
 *  workspace's newest published flow of that slug (the one its pool lists). */
async function publishedSegment(ctx: any, row: Doc<"workflows">, slug: string): Promise<Doc<"workflows"> | null> {
  const own: Doc<"workflows"> | null = (await holdsFlow(ctx, row.user_id, row)) ? await flowBySlug(ctx, row.user_id, slug) : null;
  if (own && own._id !== row._id && own.runs_from === "library") return own;
  const pool: Doc<"workflows">[] = row.workspace ? await ctx.db.query("workflows").withIndex("by_workspace", (q: any) => q.eq("workspace", row.workspace)).collect() : [];
  const named = pool.filter((w) => w.slug === slug && w._id !== row._id && w.runs_from !== "repo").sort((a, b) => b.updated_at - a.updated_at);
  return named.find((w) => w.runs_from === "library") ?? named.find((w) => publishableFlowSource(w.source)) ?? null;
}

/**
 * The team's library flow a teammate's own copy stands in for (sd-6638): the flow the run's team keeps in the library
 * under the copy's slug, so a run from the copy reads what the team's own hosts read, never whatever file that machine
 * pushed last. Null when the copy is in the library itself or pinned to its checkout (`cast flow pin <flow> --repo`),
 * when it is not the caller's own, when the workspace is not a team the caller belongs to, and when the team keeps no
 * such flow in its library.
 */
export async function teamLibraryFlowFor(ctx: any, userId: Id<"users">, rowId: Id<"workflows"> | undefined, workspace: string | undefined): Promise<Doc<"workflows"> | null> {
  const row: Doc<"workflows"> | null = rowId ? await ctx.db.get(rowId) : null;
  if (!row || row.runs_from || String(row.user_id) !== String(userId)) return null;
  const ws = workspace ?? row.workspace;
  if (parseWorkspaceKey(ws)?.type !== "team" || !(await workspaceGrantsAccess(ctx, userId, ws))) return null;
  const named: Doc<"workflows">[] = await ctx.db.query("workflows").withIndex("by_workspace_slug", (q: any) => q.eq("workspace", ws).eq("slug", row.slug)).collect();
  return named.filter((w) => w._id !== row._id && w.runs_from === "library").sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
}

/** Whether the row stands at a version pushed from a file. */
async function standsOnFile(ctx: any, row: Doc<"workflows">): Promise<boolean> {
  const at: Doc<"workflow_versions"> | null = row.version_id ? await ctx.db.get(row.version_id) : null;
  return !!at?.pushed_from;
}

/** The row now stands at this version (workflows.version_id): a run started with no version named pins it. */
async function standAt<T extends { id: Id<"workflow_versions"> }>(ctx: any, row: Doc<"workflows">, version: T): Promise<T> {
  if (String(row.version_id) !== String(version.id)) await ctx.db.patch(row._id, { version_id: version.id });
  return version;
}

const currentVersion = libraryVersionOf;

/**
 * The version a flow pinned to its repo stands at: its file's newest push from
 * the place the row last named, else its newest push from any file. Null when
 * no version came from a file.
 */
async function fileVersionOf(ctx: any, row: Doc<"workflows">): Promise<Doc<"workflow_versions"> | null> {
  const o = row.origin;
  const own = o?.device_id && o.root ? await newestOfLine(ctx, row._id, placeLine({ device_id: o.device_id, root: o.root })) : null;
  if (own) return own;
  const recent: Doc<"workflow_versions">[] = await ctx.db.query("workflow_versions").withIndex("by_workflow_at", (q: any) => q.eq("workflow_id", row._id)).order("desc").take(FILE_VERSION_WINDOW);
  return recent.find((v) => v.pushed_from) ?? null;
}
const FILE_VERSION_WINDOW = 200;

/** The base flow a library flow extends: the owner's flow whose file the `extends` path names, from the same checkout when two match. */
async function baseOf(ctx: any, row: Doc<"workflows">): Promise<Doc<"workflows"> | null> {
  const ext = flowGraphAttr(row.source, "extends");
  if (!ext) return null;
  // A library flow by slug: the owner's, else the one in the flow's workspace.
  if (!isExtendsPath(ext)) {
    const own = (await holdsFlow(ctx, row.user_id, row)) ? await flowBySlug(ctx, row.user_id, ext) : null;
    if (own && own._id !== row._id) return own;
    const pool: Doc<"workflows">[] = row.workspace ? await ctx.db.query("workflows").withIndex("by_workspace", (q: any) => q.eq("workspace", row.workspace)).collect() : [];
    return pool.find((w) => w.slug === ext && w._id !== row._id) ?? null;
  }
  const file = extendsFile(row);
  if (!file) return null;
  const rows: Doc<"workflows">[] = await ctx.db.query("workflows").withIndex("by_user_id", (q: any) => q.eq("user_id", row.user_id)).collect();
  // A flow whose author left its team stays on what the team holds: what they push since is their own.
  const held = await holdsFlow(ctx, row.user_id, row);
  const hits = rows.filter((w) => w._id !== row._id && w.origin?.file === file && (held || w.workspace === row.workspace));
  return hits.find((w) => w.origin?.root === row.origin?.root) ?? hits.sort((a, b) => b.updated_at - a.updated_at)[0] ?? null;
}

/**
 * The library versions a run on this flow executes, the flow first, then
 * each base it extends, then each segment those versions pinned and the
 * segments those pinned in turn: the run records them at its start
 * (workflow_runs.flow_versions). Nothing for a flow that does not run from
 * the library, or has no version with content yet: that run resolves its
 * graph as before.
 */
export async function runFlowVersions(ctx: any, workflowId: Id<"workflows"> | undefined): Promise<{ flow_versions?: Array<{ workflow_id: Id<"workflows">; version_id: Id<"workflow_versions"> }> }> {
  const row: Doc<"workflows"> | null = workflowId ? await ctx.db.get(workflowId) : null;
  if (row?.runs_from !== "library") return {};
  const out: Array<{ workflow_id: Id<"workflows">; version_id: Id<"workflow_versions"> }> = [];
  for (let at: Doc<"workflows"> | null = row; at && out.length < 8; at = await baseOf(ctx, at)) {
    if (out.some((x) => x.workflow_id === at!._id)) break;
    const ver = await currentVersion(ctx, at._id);
    if (!ver) {
      if (at === row) return {};
      break;
    }
    out.push({ workflow_id: at._id, version_id: ver._id });
  }
  return { flow_versions: await withSegments(ctx, out) };
}

/**
 * Why another account's machine may not run this flow for a teammate, or null when it may. Its command stations run as
 * that machine's user, so the graph is one its own person or an admin of the team put in the library, bases and
 * segments included: a copy only the caller has seen is theirs to run on a machine of their own. A flow with no row is
 * the machine's own file by that name.
 */
export async function lentMachineRefusal(ctx: any, o: { workflowId: Id<"workflows"> | undefined; host: Id<"users">; teamId: Id<"teams"> | undefined }): Promise<string | null> {
  const row: Doc<"workflows"> | null = o.workflowId ? await ctx.db.get(o.workflowId) : null;
  if (!row) return null;
  const library = `a line machine runs only a flow the team keeps in its library, saved there by an admin`;
  const { flow_versions } = await runFlowVersions(ctx, row._id);
  if (!flow_versions?.length || !o.teamId || row.workspace !== `team:${o.teamId}`) return `${row.slug} is your own copy, and ${library}`;
  for (const x of flow_versions) {
    const ver: Doc<"workflow_versions"> | null = await ctx.db.get(x.version_id);
    if (ver?.by && (String(ver.by) === String(o.host) || (await isTeamAdmin(ctx, ver.by, o.teamId)))) continue;
    const flow: Doc<"workflows"> | null = await ctx.db.get(x.workflow_id);
    return `the current version of ${flow?.slug ?? row.slug} was saved by someone who is not an admin, and ${library}`;
  }
  return null;
}

/**
 * Why `userId` may not start this run on the machine the role's pool placed it on, or null when they may. A teammate
 * borrowing another account's machine brings a task, never a graph of their own, and only to a role they may steer
 * (orgLine.requeueCore asks the same). The role's own runner starts what its sweep would.
 */
export async function lentStartRefusal(ctx: any, o: { userId: Id<"users">; role: Doc<"org_roles"> | null; runner: string | undefined; host: string | undefined; workflowId: Id<"workflows"> | undefined }): Promise<string | null> {
  if (!o.role || !o.host || o.host === String(o.userId) || o.runner === String(o.userId)) return null;
  if (!(await userCanAccessRole(ctx, o.userId, o.role))) return `you cannot steer @${o.role.handle}'s line`;
  return lentMachineRefusal(ctx, { workflowId: o.workflowId, host: o.host as Id<"users">, teamId: o.role.team_id });
}

/** The versions after each segment their versions pinned, breadth first, each flow and slug once (a runner reads a
 *  segment by slug, cli daemonGraph.ts parseLibraryRun). A pin whose version keeps no graph is left to the host. */
async function withSegments(ctx: any, versions: FlowVersions): Promise<FlowVersions> {
  const out = [...versions];
  const flows = new Set(out.map((x) => String(x.workflow_id)));
  const slugs = new Set<string>();
  for (const x of out) slugs.add(((await ctx.db.get(x.workflow_id)) as Doc<"workflows"> | null)?.slug ?? "");
  for (let i = 0; i < out.length && out.length < MAX_RUN_VERSIONS; i++) {
    const ver: Doc<"workflow_versions"> | null = await ctx.db.get(out[i]!.version_id);
    for (const pin of ver?.segments ?? []) {
      if (flows.has(String(pin.workflow_id)) || slugs.has(pin.slug) || out.length >= MAX_RUN_VERSIONS) continue;
      const seg: Doc<"workflow_versions"> | null = await ctx.db.get(pin.version_id);
      if (!holdsGraph(seg)) continue;
      flows.add(String(pin.workflow_id));
      slugs.add(pin.slug);
      out.push({ workflow_id: pin.workflow_id, version_id: pin.version_id });
    }
  }
  return out;
}
const MAX_RUN_VERSIONS = 24;

type FlowVersions = Array<{ workflow_id: Id<"workflows">; version_id: Id<"workflow_versions"> }>;

/** Every station a version's graph names: the version's node list, its graph's nodes, and the ids its source declares. */
function stationsOfGraph(ver: Doc<"workflow_versions"> | null, graph: { nodes?: Array<{ id: string }>; source?: string } | null | undefined, into = new Set<string>()): Set<string> {
  for (const n of ver?.nodes ?? []) into.add(n.id);
  for (const n of graph?.nodes ?? []) into.add(n.id);
  for (const m of (graph?.source ?? "").matchAll(/^\s*([A-Za-z_]\w*)\s*\[/gm)) into.add(m[1]!);
  return into;
}

/** Every station a run on these versions can stand at. A version lists only some of its nodes, and a variant's holds
 *  only what it changes, so the ids also come from each version's own graph source, the flow's and its bases'. */
async function stationsOf(ctx: any, flowVersions: FlowVersions): Promise<Set<string>> {
  const stations = new Set<string>();
  for (const fv of flowVersions) {
    const ver: Doc<"workflow_versions"> | null = await ctx.db.get(fv.version_id);
    stationsOfGraph(ver, ver?.snapshot, stations);
  }
  return stations;
}

/**
 * The version a run of a flow outside the library moves onto. Such a run keeps the version it started on, and when
 * that came from no checkout's file a restarted runner rebuilds the same graph from it (cli daemonGraph.ts), so nothing
 * else takes the run past a station its flow has since changed: the Mac mini's onefix runs kept Land's pull-request
 * stations after Land dropped them (2026-12-15).
 *
 * A pin pushed from a checkout's file moves onto that checkout's newest push (its line, docs/architecture/line-versions.md
 * LV1), whichever version the row stands at: the row takes a push from every checkout that runs the slug, so it rarely
 * stands at the run's own (Union's `change` row took 13 pushes in 40 minutes on 2026-12-15 and ct-110023's resume was
 * refused). When the pin is its line's newest, that is the pin itself. Any other pin (no file, the library) moves onto
 * the version the row stands at (lib/runGraph.ts versionToPin), and only when that version is of the pin's own line.
 */
async function rowVersionFor(ctx: any, run: Doc<"workflow_runs">): Promise<{ ver: Doc<"workflow_versions">; stations: Set<string> } | { why: string }> {
  if (run.flow_versions?.length) return { why: "the run reads library versions, and its flow no longer runs from the library" };
  const pin: Doc<"workflow_versions"> | null = run.graph_version_id ? await ctx.db.get(run.graph_version_id) : null;
  if (pin?.line && pin.line !== LIBRARY_LINE && run.workflow_id) {
    const ver = await newestOfLine(ctx, run.workflow_id, pin.line);
    const graph = await graphOfVersion(ctx, ver);
    if (!ver || !graph) return { why: `the newest push from ${pin.line} keeps no graph` };
    return { ver, stations: stationsOfGraph(ver, graph) };
  }
  const ver = await versionToPin(ctx, run.workflow_id);
  const graph = await graphOfVersion(ctx, ver);
  if (!ver || !graph) return { why: "the version its row stands at keeps no graph" };
  if ((pin?.line ?? null) !== (ver.line ?? null)) return { why: `its row stands at a push from ${ver.line ?? "no file"}, another place than the run's version came from` };
  return { ver, stations: stationsOfGraph(ver, graph) };
}

/**
 * One run onto its flow's current version before it resumes at `at` (`cast workflow resume --current-flow`): a fix
 * saved since the run started reaches it. A library flow's run moves onto the library's current versions, any other
 * onto its own checkout's newest push, or for a pin from no file the version its row stands at (rowVersionFor); a run
 * already on that version stays as it is. Refused when there is none to move onto, or its graph has no `at`. `check`
 * refuses the same way and moves nothing.
 */
export async function repinRunForResume(ctx: any, run: Doc<"workflow_runs">, at: string, opts: { check?: boolean } = {}): Promise<void> {
  const { flow_versions } = await runFlowVersions(ctx, run.workflow_id);
  if (!flow_versions?.length) {
    const row = await rowVersionFor(ctx, run);
    if ("why" in row) throw new ConvexError(`The run has no current version to move onto: ${row.why}`);
    if (!row.stations.has(at)) throw new ConvexError(`The flow's current version has no station ${at}`);
    if (!opts.check && String(run.graph_version_id) !== String(row.ver._id)) await ctx.db.patch(run._id, { graph_version_id: row.ver._id });
    return;
  }
  if (!(await stationsOf(ctx, flow_versions)).has(at)) throw new ConvexError(`The flow's current version has no station ${at}`);
  if (!opts.check) await ctx.db.patch(run._id, { flow_versions });
}

/**
 * repinLiveRuns for a flow outside the library: the named live run onto its own checkout's newest push, or for a pin
 * from no file the version its row stands at (rowVersionFor), marked for its machine to restart the runner as a library
 * run is. A run already on that version moves nothing. One run at a time, since each run's version is its own.
 */
async function repinRowRun(ctx: any, args: { workflow_id: Id<"workflows">; run_id?: Id<"workflow_runs">; dry?: boolean }) {
  if (!args.run_id) throw new ConvexError("That flow does not run from the library: name one of its runs (run_id) to move it onto its flow's current version");
  const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run_id);
  if (!run || String(run.workflow_id) !== String(args.workflow_id) || !["pending", "running", "paused"].includes(run.status)) throw new ConvexError("That run is not a live run of this flow");
  const row = await rowVersionFor(ctx, run);
  if ("why" in row) return { versions: [], moved: [], kept: [{ run: String(run._id), why: row.why }] };
  const versions = [String(row.ver._id)];
  if (String(run.graph_version_id) === versions[0]) return { versions, moved: [], kept: [] };
  if (run.current_node_id && !row.stations.has(run.current_node_id)) return { versions, moved: [], kept: [{ run: String(run._id), why: `the current graph has no ${run.current_node_id}` }] };
  if (!args.dry) await ctx.db.patch(run._id, { graph_version_id: row.ver._id, restart_runner_at: Date.now() });
  return { versions, moved: [await movedLabel(ctx, run)], kept: [] };
}

/** How a moved run reads in repinLiveRuns' answer: its task at its station. */
async function movedLabel(ctx: any, run: Doc<"workflow_runs">): Promise<string> {
  const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
  return `${task?.short_id ?? String(run._id)}@${run.current_node_id ?? "start"}`;
}

/**
 * Moves a library flow's live runs onto its current versions (run with
 * packages/convex/run.sh). A run reads the versions it started on, resume
 * included, so a fix saved to a station a waiting run has not reached yet
 * never reaches it: Union's Ship answers on runs started on agentwatch v17
 * failed at an Eval line v18 had fixed (ct-61712, 2026-10-27). A run whose
 * current station the current graph lacks keeps its versions. A live runner
 * holds the graph it loaded at start, so each moved run is marked for its
 * machine to restart the runner once it waits at a gate (restart_runner_at):
 * a re-pin alone left Union's 95 runs at a card on their old Eval
 * (2026-10-27). A flow outside the library moves one named run onto its
 * checkout's newest push (repinRowRun). `dry` reports.
 */
export const repinLiveRuns = internalMutation({
  args: { workflow_id: v.id("workflows"), started_before: v.optional(v.number()), run_id: v.optional(v.id("workflow_runs")), dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const flow: Doc<"workflows"> | null = await ctx.db.get(args.workflow_id);
    const { flow_versions } = await runFlowVersions(ctx, args.workflow_id);
    if (flow && !flow_versions?.length) return await repinRowRun(ctx, args);
    if (!flow?.workspace || !flow_versions?.length) throw new ConvexError("That flow does not run from the library");
    const stations = await stationsOf(ctx, flow_versions);
    const key = (fv: ReadonlyArray<{ version_id: Id<"workflow_versions"> }> | undefined) => (fv ?? []).map((x) => String(x.version_id)).join(",");
    const moved: string[] = [];
    const kept: Array<{ run: string; why: string }> = [];
    for (const status of ["pending", "running", "paused"] as const) {
      const runs: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs").withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", flow.workspace).eq("status", status)).collect();
      for (const run of runs) {
        // A run that never recorded versions reads its checkout's file; only naming it (`run_id`) moves it onto the library.
        if (String(run.workflow_id) !== String(args.workflow_id) || (args.run_id ? String(run._id) !== String(args.run_id) : !run.flow_versions?.length)) continue;
        if (args.started_before && run.created_at >= args.started_before) continue;
        if (key(run.flow_versions) === key(flow_versions)) continue;
        if (run.current_node_id && !stations.has(run.current_node_id)) { kept.push({ run: String(run._id), why: `the current graph has no ${run.current_node_id}` }); continue; }
        if (!args.dry) await ctx.db.patch(run._id, { flow_versions, restart_runner_at: Date.now() });
        moved.push(await movedLabel(ctx, run));
      }
    }
    return { versions: flow_versions.map((x) => String(x.version_id)), moved, kept };
  },
});

/** What a runner materializes for a run that recorded library versions (getForDaemon's `library`), in the order it writes them: the flow, then its bases, then its segments. A segment published outside the library keeps its graph apart (graphOfVersion). */
export async function libraryOfRun(ctx: any, run: Pick<Doc<"workflow_runs">, "flow_versions">): Promise<{ library?: { versions: Array<{ workflow_id: string; version_id: string; slug: string | null; snapshot: Snapshot }> } }> {
  if (!run.flow_versions?.length) return {};
  const versions = [];
  for (const fv of run.flow_versions) {
    const snapshot = await graphOfVersion(ctx, await ctx.db.get(fv.version_id));
    if (!snapshot) return {};
    const row: Doc<"workflows"> | null = await ctx.db.get(fv.workflow_id);
    versions.push({ workflow_id: String(fv.workflow_id), version_id: String(fv.version_id), slug: row?.slug ?? null, snapshot });
  }
  return { library: { versions } };
}

/** The library as a line version's run will read it (`cast workflow run --task`, repoLine.lineVersionFile), versions picked now. */
export async function libraryOfFlow(ctx: any, workflowId: Id<"workflows">) {
  const { flow_versions } = await runFlowVersions(ctx, workflowId);
  return flow_versions ? await libraryOfRun(ctx, { flow_versions }) : {};
}

// ── versions, restore and pin, for the CLI and the web ──────────────────────

async function flowFor(ctx: any, userId: Id<"users">, ref: string): Promise<Doc<"workflows">> {
  const byId = /^[a-z0-9]{32}$/.test(ref) ? await ctx.db.get(ref as Id<"workflows">).catch(() => null) : null;
  const row: Doc<"workflows"> | null = byId ?? await flowBySlug(ctx, userId, ref);
  if (!row || !(await holdsFlow(ctx, userId, row))) throw new ConvexError(`No flow ${ref}`);
  return row;
}

async function versionsOf(ctx: any, row: Doc<"workflows">) {
  // The newest 500, oldest first.
  const vs: Doc<"workflow_versions">[] = (await ctx.db.query("workflow_versions").withIndex("by_workflow_at", (q: any) => q.eq("workflow_id", row._id)).order("desc").take(500)).reverse();
  const names = new Map<string, string | null>();
  for (const ver of vs) if (!names.has(String(ver.by))) names.set(String(ver.by), ((await ctx.db.get(ver.by)) as any)?.name ?? null);
  const current = row.runs_from === "library" ? [...vs].reverse().find((x) => x.snapshot)?._id : undefined;
  // Its own number (seq, which a card's label and a restore name), else its place among the newest 500.
  return vs.map((ver, i) => ({
    n: ver.seq ?? i + 1, id: ver._id, at: ver.at, by: names.get(String(ver.by)) ?? null, graph_hash: ver.graph_hash, changed: ver.changed,
    restorable: !!ver.snapshot, current: ver._id === current,
  })).reverse();
}

/** A flow's versions, newest first, and where its runs read it. */
async function versionsCore(ctx: any, userId: Id<"users">, ref: string) {
  const row = await flowFor(ctx, userId, ref);
  return { slug: row.slug, runs_from: row.runs_from ?? null, versions: await versionsOf(ctx, row) };
}

/** That version's content written back as the flow's current one: a new version, so history stays linear. */
async function restoreCore(ctx: any, userId: Id<"users">, ref: string, version: string, now = Date.now()) {
  const row = await flowFor(ctx, userId, ref);
  const list = await versionsOf(ctx, row);
  const want = list.find((x) => String(x.id) === version || `v${x.n}` === version || String(x.n) === version);
  if (!want) throw new ConvexError(`${row.slug} has no version ${version}`);
  const ver: Doc<"workflow_versions"> | null = await ctx.db.get(want.id);
  if (!ver?.snapshot) throw new ConvexError(`v${want.n} of ${row.slug} was kept before versions held their content, so it cannot be restored`);
  const s = ver.snapshot;
  await ctx.db.patch(row._id, {
    name: s.name, label: s.label, goal: s.goal, source: s.source, nodes: s.nodes, edges: s.edges,
    ...(row.origin ? { origin: { ...row.origin, file: s.file, files: s.files, graph_hash: ver.graph_hash, nodes: ver.nodes } } : {}),
    updated_at: now,
  });
  // The same graph as that version: a new row in the history, so the restore is itself a version.
  const seq = await nextSeq(ctx, row._id);
  const id = await ctx.db.insert("workflow_versions", { workflow_id: row._id, graph_hash: ver.graph_hash, nodes: ver.nodes, changed: [], by: userId, at: now, snapshot: s, line: LIBRARY_LINE, seq, ...(ver.segments ? { segments: ver.segments } : {}) });
  await ctx.db.patch(row._id, { version_id: id });
  return { slug: row.slug, restored: want.n, version: seq, version_id: id };
}

/** Where a flow's runs read its graph: the library's current version, or the checkout's file. A switch to the library keeps the flow as it stands as its first version with content. */
async function pinCore(ctx: any, userId: Id<"users">, ref: string, to: "library" | "repo", now = Date.now()) {
  const row = await flowFor(ctx, userId, ref);
  await ctx.db.patch(row._id, { runs_from: to, updated_at: now });
  // The row stands where its runs now read: the library's current version, or its file's newest push.
  const standing = to === "library" ? await currentVersion(ctx, row._id) : await fileVersionOf(ctx, row);
  if (standing) await standAt(ctx, row, { id: standing._id });
  // A library flow never pushed from a file since it was saved there: its file, as the row last named it, is a version
  // of its own, so its runs read that checkout.
  else if (to === "repo") { if (row.origin?.device_id && row.origin.root) await recordWorkflowVersion(ctx, row._id, userId, row.origin, now); }
  else await recordWorkflowVersion(ctx, row._id, userId, row.origin ? { graph_hash: row.origin.graph_hash, nodes: row.origin.nodes } : undefined, now);
  return { slug: row.slug, runs_from: to };
}

const cliAuth = async (ctx: any, token: string) => {
  const auth = await verifyApiToken(ctx, token);
  if (!auth) throw new ConvexError("Unauthorized");
  return auth.userId as Id<"users">;
};
const webAuth = async (ctx: any) => {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new ConvexError("Not signed in");
  return userId;
};

/** `cast flow versions|restore|pin` (cli flowVersionsCommand.ts), one route for the three. */
export const fromCli = mutation({
  args: { api_token: v.string(), op: v.union(v.literal("versions"), v.literal("restore"), v.literal("pin")), flow: v.string(), version: v.optional(v.string()), to: v.optional(v.union(v.literal("library"), v.literal("repo"))) },
  handler: async (ctx, args) => {
    const userId = await cliAuth(ctx, args.api_token);
    if (args.op === "versions") return await versionsCore(ctx, userId, args.flow);
    if (args.op === "restore") return await restoreCore(ctx, userId, args.flow, args.version ?? "");
    if (!args.to) throw new ConvexError("Say where the flow's runs read it: library or repo");
    return await pinCore(ctx, userId, args.flow, args.to);
  },
});
export const webVersions = query({
  args: { flow: v.string() },
  handler: async (ctx, args) => versionsCore(ctx, await webAuth(ctx), args.flow),
});
export const webRestore = mutation({
  args: { flow: v.string(), version: v.string() },
  handler: async (ctx, args) => restoreCore(ctx, await webAuth(ctx), args.flow, args.version),
});
export const webPin = mutation({
  args: { flow: v.string(), to: v.union(v.literal("library"), v.literal("repo")) },
  handler: async (ctx, args) => pinCore(ctx, await webAuth(ctx), args.flow, args.to),
});
