// A segment a flow composes (`flow="land"`) runs as the workspace published it, whatever the checkout's own file says:
// a library save pins the published copy for every run of that version (convex flowVersions.ts segmentPins), and a run
// from the pool reads it too. When the two part, nothing said so. Union's onefix pinned its Land of Nov 22 through
// every save from Nov 23 to Dec 6 while main's land.cast moved on, and that Merge refused approved prompt changes
// (ct-99788). `cast flow publish` and `cast flow save` read the published copy as a runner would and name the
// stations it does not share with the file this checkout composes, and name the library flows that keep an older pin
// of a segment just published.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { flowSegmentSlugs } from "@codecast/shared/contracts/flowPool";
import { graphExtends, graphNodeHashes, parseWorkflowFile, resolveFlowSource } from "./parser.js";
import { materializePushedFlow, type PushedPoolRow } from "./flowPool.js";
import { teamFlowFile } from "./teamFlowIndex.js";
import type { WorkflowGraph } from "./types.js";

/** A segment whose published copy is not the file this checkout composes for it: the stations that differ, or why the copy does not parse. */
export type SegmentDrift = { slug: string; file: string; published: PushedPoolRow; stations: string[]; unreadable?: string };

/** The published flow a save pins as `slug` (convex flowVersions.ts publishedSegment): the workspace's library flow of
 *  that name, else its newest published one, never one pinned to its repo, whose runs read the checkout's file. */
export function pinnedSegment(pool: ReadonlyArray<PushedPoolRow>, slug: string): PushedPoolRow | null {
  const named = pool.filter((r) => r.slug === slug && r.runs_from !== "repo").sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  return named.find((r) => r.runs_from === "library") ?? named[0] ?? null;
}

const stationHashes = (graph: WorkflowGraph) => new Map(graphNodeHashes(graph).map((n) => [n.id, n.h]));

/** How a published copy, read as a runner reads it, differs from a flow file here: the stations whose node or routes
 *  differ, none when they match, or why the copy does not parse. Null when the file here does not parse. */
function versusPublished(file: string, published: PushedPoolRow, cache: string): { stations: string[]; unreadable?: string } | null {
  let ours: Map<string, string>;
  try { ours = stationHashes(parseWorkflowFile(file)); } catch { return null; }
  try {
    const theirs = stationHashes(parseWorkflowFile(materializePushedFlow(published, cache)));
    return { stations: [...new Set([...ours.keys(), ...theirs.keys()])].filter((id) => ours.get(id) !== theirs.get(id)).sort() };
  } catch (err) {
    // Paths read as the publisher's checkout held them, not as this machine's scratch copy of it.
    const copy = path.join(cache, published._id.replace(/[^\w-]/g, "")) + path.sep;
    return { stations: [], unreadable: (err instanceof Error ? err.message : String(err)).replaceAll(copy, "").replaceAll(cache + path.sep, "") };
  }
}

function withCache<T>(fn: (cache: string) => T): T {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "cast-segments-"));
  try { return fn(cache); } finally { fs.rmSync(cache, { recursive: true, force: true }); }
}

/** Each segment the flow in `file` composes whose published copy differs from the file this checkout reads for it. A
 *  segment with no file here (a shipped one, or the pool's own copy) or none published is left out. */
export function segmentDrift(file: string, pool: ReadonlyArray<PushedPoolRow>): SegmentDrift[] {
  const abs = path.resolve(file);
  return withCache((cache) => flowSegmentSlugs(fs.readFileSync(abs, "utf-8")).flatMap((slug) => {
    const here = resolveFlowSource(slug, path.dirname(abs));
    const published = pinnedSegment(pool, slug);
    if (!here?.file || !published || here.file === teamFlowFile(slug)) return [];
    const diff = versusPublished(here.file, published, cache);
    return diff && (diff.stations.length || diff.unreadable) ? [{ slug, file: here.file, published, ...diff }] : [];
  }));
}

/** The library flows that compose `slug` when publishing `file` as it changes the copy they pinned: each saved version
 *  keeps the copy of a segment pinned at that save. None when nothing was published as `slug` before, or `file` is it. */
export function staleComposers(file: string, slug: string, pool: ReadonlyArray<PushedPoolRow>): string[] {
  const composers = [...new Set(pool.filter((r) => r.runs_from === "library" && r.slug !== slug && flowSegmentSlugs(r.source).includes(slug)).map((r) => r.slug))].sort();
  const before = pinnedSegment(pool, slug);
  if (!composers.length || !before) return [];
  const diff = withCache((cache) => versusPublished(path.resolve(file), before, cache));
  return diff && (diff.stations.length || diff.unreadable) ? composers : [];
}

const listed = (ids: string[], max = 4) => (ids.length <= max ? ids.join(", ") : `${ids.slice(0, max).join(", ")} and ${ids.length - max} more`);
const when = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : null);

/**
 * What `cast flow publish` and `cast flow save` print once the flow in `file` (named `flow`) is published, read
 * against the pool as it stood before: each segment it runs from a published copy that differs from this checkout's
 * file, with the file to publish first, and the library flows that compose it and keep an older pin of it.
 */
export function segmentDriftWords(file: string, flow: string, pool: ReadonlyArray<PushedPoolRow>, cwd: string): string[] {
  const words = segmentDrift(file, pool).map((d) => {
    const rel = path.relative(cwd, d.file) || d.file;
    // A file that only extends another by path holds none of the stations: publish the one it extends.
    const ext = graphExtends(fs.readFileSync(d.file, "utf-8"));
    const own = ext && /[/\\]|\.cast$/.test(ext) ? path.relative(cwd, path.resolve(path.dirname(d.file), ext)) : rel;
    const who = [d.published.by, when(d.published.updated_at)].filter(Boolean).join(", ");
    const what = d.unreadable ? `and that copy does not parse on its own (${d.unreadable})` : `which differs from ${rel} here at ${listed(d.stations)}`;
    return `! ${flow} runs ${d.slug} as the pool published it${who ? ` (${who})` : ""}, ${what}. Publish ${own} first (cast flow publish ${own}), then ${flow} again.`;
  });
  const stale = staleComposers(file, flow, pool);
  if (stale.length) {
    const one = stale.length === 1;
    words.push(`! ${listed(stale)} compose${one ? "s" : ""} ${flow} and keep${one ? "s" : ""} the copy pinned when ${one ? "it was" : "each was"} last published: publish ${one ? "it" : "them"} again so ${one ? "its" : "their"} next runs read this one.`);
  }
  return words;
}
