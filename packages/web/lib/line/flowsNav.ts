// The Flows app's sections, as the app's own sidebar nests them under its Flows row (option A of the Flows navigation
// mock): Pipelines, Volume, Signals, Problems, Runs and Shipped, each a real address with ONE count, red when the count
// is a bad one (runs stalled, deploys regressed). Decisions is not one of them: the Flows decisions are the Decisions
// page narrowed to flows, reached from the strip's figure. The same sections draw as a tab row on the Flows page where
// the sidebar is hidden (a phone, a collapsed sidebar), and the stages' sublines draw as one strip under the page's
// title. The Flows page (LineWorkspace) publishes them here while it is open; the sidebar reads them.
import { create } from "zustand";
import { flowDecisionsHref } from "../decisions/decisionSet";
import { PIPELINE_LABELS, type PipelineStage, type StageFigure } from "./pipeline";
import type { LineSelectionPatch } from "./lineWorkspaceUrl";

export type FlowsSectionKey = "pipelines" | Exclude<PipelineStage, "decisions">;

export type FlowsSection = { key: FlowsSectionKey; label: string; href: string; n: number | null; bad: boolean; active: boolean };

/** The sections in the order work moves through them, after the team's pipelines. */
export const FLOWS_SECTIONS: ReadonlyArray<FlowsSectionKey> = ["pipelines", "volume", "signals", "problems", "flows", "shipped"];

/** Each section with its one count: what a bad figure counts (stalled, regressed) when there is any, else the stage's own. */
export function flowsSections(figures: Record<PipelineStage, StageFigure>, at: PipelineStage | null, pipelinesOpen: boolean, hrefOf: (stage: PipelineStage) => string): FlowsSection[] {
  return FLOWS_SECTIONS.map((key) => {
    if (key === "pipelines") return { key, label: "Pipelines", href: "/flows", n: null, bad: false, active: pipelinesOpen };
    const f = figures[key];
    const bad = !!f.bad;
    return { key, label: PIPELINE_LABELS[key], href: hrefOf(key), n: bad ? f.bad! : f.n, bad, active: !pipelinesOpen && at === key };
  });
}

export type StripFigure = { key: PipelineStage; href: string; n: number | null; unit: string; states: Array<{ words: string; bad: boolean; href: string }> };

/** The strip under a Flows page's title: each stage's number and what is wrong or waiting with it, each opening the list
 *  it counts (`to`, through `patchHref`), else its section (the decisions figure the Decisions page's flows). Calm and
 *  live states stay in their sections. */
export function flowsStrip(figures: Record<PipelineStage, StageFigure>, hrefOf: (stage: PipelineStage) => string, patchHref: (patch: LineSelectionPatch) => string): StripFigure[] {
  const order: PipelineStage[] = ["decisions", "volume", "signals", "problems", "flows", "shipped"];
  return order.map((key) => {
    const f = figures[key];
    const home = key === "decisions" ? flowDecisionsHref({}) : hrefOf(key);
    // The decisions live on the Decisions page, so their figures go there straight, not through the old address.
    const go = (to: LineSelectionPatch) => (key === "decisions" ? flowDecisionsHref(to) : patchHref(to));
    return {
      key,
      href: f.to ? go(f.to) : home,
      n: f.n,
      unit: f.unit,
      states: f.state.filter((s) => s.tone === "bad" || s.tone === "warn" || s.tone === "ask" || key === "problems").map((s) => ({ words: s.words, bad: s.tone === "bad", href: s.to ? go(s.to) : home })),
    };
  });
}

/** What the open Flows page publishes for the sidebar: null while no Flows page is open. */
export const useFlowsNav = create<{ sections: FlowsSection[] | null }>(() => ({ sections: null }));
