// The shipped pool of flows as the web reads it (docs/architecture/flows.md
// FL2, FL6). The web has no DOT parser, so this module renders each shipped
// flow, parsed with its segments expanded, into two committed snapshots under
// packages/web/lib/line. The first is what the pool lists (kind, stations in
// order, ends, the segments it uses) and the graph to draw; every surface
// that names a flow loads it. The second is each station's words and settings
// (prompt, script, model, limits), read only when a person opens a station,
// so the web loads it on demand. `shippedFlows.test.ts` fails when a template
// moves and a snapshot did not; regenerate with
//
//   bun packages/cli/scripts/gen-shipped-flows.ts
import * as path from "node:path";
import type { WorkflowEdge } from "./types";
import { describeFlow, joinsPool, type PoolWhere } from "./flowPool";
import { parseWorkflowSource, type ReadFile } from "./parser";
import { Parser, tokenize } from "./rawGraph";
import { decideStart } from "./startFacts";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates";
import { sourceSaysOwnResults } from "@codecast/shared/contracts/ownResults";

export const SHIPPED_FLOWS_SNAPSHOT_PATH = "packages/web/lib/line/shippedFlows.generated.ts";

const NODE_FIELDS = ["id", "label", "shape", "type", "backend", "agent", "segment", "segment_label", "segment_flow", "segment_entry", "segment_exit", "slot", "segment_generated", "stop", "max_visits", "timeout", "machine", "fold", "asks_if", "subagent_of", "segment_description"] as const;

/** The words a station runs (its prompt, script, guidance, the document a person decides on). A checkout's report carries
 *  them on its nodes, since the web reads a checkout's flow from that report alone (web lib/line/flowOutline.ts); the
 *  shipped snapshot keeps them apart, loaded when someone opens a station (shippedFlowStations.generated.ts). */
const WORD_FIELDS = ["prompt", "guide", "system", "script", "doc"] as const;

export function snapshotEdge(e: WorkflowEdge) {
  return { from: e.from, to: e.to, ...(e.label ? { label: e.label } : {}), ...(e.condition ? { condition: e.condition } : {}) };
}

/** One flow as the web reads it with no parser: what the pool lists, and its graph with segments and `extends` expanded.
 *  A repo's flow names its file, so its `extends` and `@file` stations resolve beside it. `facts`: a checkout's, which
 *  decide the start as a run there decides it (startFacts.ts). `words`: carry each station's words on its node. `read`: where the graph's
 *  files are read from when not the disk. `cut` on the answer: the facts sent the start one way, so the graph is not the whole file's. */
export function flowSnapshot(slug: string, src: string, where: PoolWhere, file: string | null, facts: Record<string, string> = {}, opts: { words?: boolean; read?: ReadFile } = {}) {
  // The main path's order is the journey's to fold again from the graph; the listing keeps its stations.
  const { where: _where, file: _file, errors: _errors, draft: _draft, path: _path, ...flow } = describeFlow(slug, src, where, file, undefined, facts, opts.read);
  const whole = parseWorkflowSource(src, file ? path.dirname(file) : undefined, opts.read ? { read: opts.read } : {}, file ?? undefined);
  const graph = decideStart(whole, facts);
  const fields: readonly string[] = opts.words ? [...NODE_FIELDS, ...WORD_FIELDS] : NODE_FIELDS;
  const nodes = [...graph.nodes.values()].map((n) => Object.fromEntries(fields.filter((k) => (n as unknown as Record<string, unknown>)[k] !== undefined).map((k) => [k, (n as unknown as Record<string, unknown>)[k]])));
  const edges = graph.edges.map(snapshotEdge);
  return { ...flow, name: graph.name, nodes, edges, ...(graph !== whole ? { cut: true as const } : {}) };
}

export function shippedFlowsSnapshot() {
  // A personal Ship says so (`graph [own_results=true]`): the web reads its stations' results as it rounds on them
  // (web lib/ship/ownRound.ts). A repository's report has no field for it, so only a shipped or pushed flow carries it.
  return Object.entries(BUILTIN_WORKFLOW_TEMPLATES).filter(([slug, src]) => joinsPool(slug, src))
    .map(([slug, src]) => ({ ...flowSnapshot(slug, src, "shipped", null), ...(sourceSaysOwnResults(src) ? { own_results: true } : {}) }));
}

export const LIBRARY_FLOW_GRAPHS_SNAPSHOT_PATH = "packages/shared/contracts/libraryFlowGraphs.generated.ts";

/** Each shipped flow's own graph attributes (`graph [kind=..., takes=...]`), by slug: what a variant that extends it by
 *  name and leaves one unset runs with (parser.ts inherit), for readers holding no parser (shared flowPool.ts
 *  flowRunAttr). `extends` and `serves` are a file's own, never inherited. */
export function libraryFlowGraphs(): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [slug, src] of Object.entries(BUILTIN_WORKFLOW_TEMPLATES)) {
    const { extends: _e, serves: _s, ...attrs } = new Parser(tokenize(src)).parseRaw().attrs;
    out[slug] = Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  }
  return out;
}

export function renderLibraryFlowGraphsModule(): string {
  return [
    "// GENERATED by `bun packages/cli/scripts/gen-shipped-flows.ts` from the",
    "// shipped templates in packages/cli/src/workflow/templates. Do not edit:",
    "// packages/cli/src/workflow/shippedFlows.test.ts fails on drift.",
    "// Each shipped flow's own graph attributes, by slug (flowPool.ts flowRunAttr).",
    "",
    "export const LIBRARY_FLOW_GRAPHS: Record<string, Record<string, string>> = {",
    ...Object.entries(libraryFlowGraphs()).map(([slug, attrs]) => `  ${JSON.stringify(slug)}: ${JSON.stringify(attrs)},`),
    "};",
    "",
  ].join("\n");
}

export const SHIPPED_FLOW_STATIONS_SNAPSHOT_PATH = "packages/web/lib/line/shippedFlowStations.generated.ts";

/** A station's words, stored once in `texts` and named by index: the change line repeats every segment's prompts. */
const STATION_TEXT_FIELDS = ["prompt", "script", "system", "doc"] as const;
const STATION_SETTING_FIELDS = ["model", "reasoning_effort", "backend", "agent", "definition", "isolated", "reviewer", "keeps_agent", "timeout", "max_visits", "max_retries", "parks", "output", "max_tokens"] as const;

export function shippedFlowStationsSnapshot(): { texts: string[]; flows: Record<string, Record<string, Record<string, string | number | boolean>>> } {
  const texts: string[] = [];
  const index = new Map<string, number>();
  const textId = (t: string) => {
    if (!index.has(t)) { index.set(t, texts.length); texts.push(t); }
    return index.get(t)!;
  };
  const flows: Record<string, Record<string, Record<string, string | number | boolean>>> = {};
  for (const [slug, src] of Object.entries(BUILTIN_WORKFLOW_TEMPLATES)) {
    if (!joinsPool(slug, src)) continue;
    const stations: Record<string, Record<string, string | number | boolean>> = {};
    for (const n of parseWorkflowSource(src).nodes.values()) {
      const out: Record<string, string | number | boolean> = {};
      for (const k of STATION_TEXT_FIELDS) if (typeof n[k] === "string" && n[k]) out[k] = textId(n[k]!);
      for (const k of STATION_SETTING_FIELDS) if (n[k] !== undefined && n[k] !== "") out[k] = n[k] as string | number | boolean;
      if (Object.keys(out).length) stations[n.id] = out;
    }
    flows[slug] = stations;
  }
  return { texts, flows };
}

export function renderShippedFlowStationsModule(): string {
  const { texts, flows } = shippedFlowStationsSnapshot();
  return [
    "// GENERATED by `bun packages/cli/scripts/gen-shipped-flows.ts` from the",
    "// shipped templates in packages/cli/src/workflow/templates. Do not edit:",
    "// packages/cli/src/workflow/shippedFlows.test.ts fails on drift.",
    "// Each station's words and settings, its texts named by index into TEXTS.",
    'import type { PackedStations } from "./flowStations";',
    "",
    "export const TEXTS: string[] = [",
    ...texts.map((t) => `  ${JSON.stringify(t)},`),
    "];",
    "",
    "export const STATIONS: Record<string, PackedStations> = {",
    ...Object.entries(flows).map(([slug, st]) => `  ${JSON.stringify(slug)}: ${JSON.stringify(st)},`),
    "};",
    "",
  ].join("\n");
}

export function renderShippedFlowsModule(): string {
  return [
    "// GENERATED by `bun packages/cli/scripts/gen-shipped-flows.ts` from the",
    "// shipped templates in packages/cli/src/workflow/templates. Do not edit:",
    "// packages/cli/src/workflow/shippedFlows.test.ts fails on drift.",
    'import type { ShippedFlow } from "./flowPool";',
    "",
    // One flow a line: small, and a template change shows as that flow's line in a diff.
    "export const SHIPPED_FLOWS: ShippedFlow[] = [",
    ...shippedFlowsSnapshot().map((f) => `  ${JSON.stringify(f)},`),
    "];",
    "",
  ].join("\n");
}
