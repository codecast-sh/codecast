import { describe, expect, test } from "bun:test";
import { flowsSections, flowsStrip } from "../flowsNav";
import type { PipelineStage, StageFigure } from "../pipeline";

const fig = (n: number | null, unit: string, state: StageFigure["state"] = [], bad?: number): StageFigure => ({ n, unit, state, ...(bad ? { bad } : {}) });
const figures: Record<PipelineStage, StageFigure> = {
  decisions: fig(3, "for you", [{ words: "5 for the team", tone: "ask" }]),
  volume: fig(312, "in today", [{ words: "23 unread", tone: "warn" }]),
  signals: fig(26, "feeds", [{ words: "2 silent", tone: "bad" }]),
  problems: fig(6024, "open", [{ words: "4,057 scored", tone: "ok" }]),
  flows: fig(2376, "running", [{ words: "Union line on", tone: "live" }, { words: "2333 stalled", tone: "bad" }], 2333),
  shipped: fig(76, "watching", [{ words: "none regressed", tone: "ok" }]),
};
const hrefOf = (st: PipelineStage) => `/flows?view=${st}`;

describe("the Flows sections the sidebar nests", () => {
  test("Pipelines first, no Decisions, running flows named Runs; one count each, the bad count in its place and red", () => {
    const s = flowsSections(figures, "signals", false, hrefOf);
    expect(s.map((x) => [x.label, x.n, x.bad, x.active])).toEqual([
      ["Pipelines", null, false, false],
      ["Volume", 312, false, false],
      ["Signals", 26, false, true],
      ["Problems", 6024, false, false],
      ["Runs", 2333, true, false],
      ["Shipped", 76, false, false],
    ]);
    expect(s[0].href).toBe("/flows");
    expect(s[2].href).toBe("/flows?view=signals");
  });

  test("on the pipelines pages Pipelines is the open one, whatever stage the address names", () => {
    expect(flowsSections(figures, "flows", true, hrefOf).filter((x) => x.active).map((x) => x.key)).toEqual(["pipelines"]);
  });
});

describe("the strip under a Flows page's title", () => {
  test("each figure with what is wrong or waiting, the decisions figure opening the Decisions page's flows", () => {
    const strip = flowsStrip(figures, hrefOf, () => "/patch");
    expect(strip.map((x) => [x.key, x.n, x.states.map((st) => `${st.words}${st.bad ? "!" : ""}`)])).toEqual([
      ["decisions", 3, ["5 for the team"]],
      ["volume", 312, ["23 unread"]],
      ["signals", 26, ["2 silent!"]],
      ["problems", 6024, ["4,057 scored"]],
      ["flows", 2376, ["2333 stalled!"]],
      ["shipped", 76, []],
    ]);
    expect(strip[0].href).toBe("/decisions?tab=team&source=flows");
    expect(strip[1].href).toBe("/flows?view=volume");
  });
});
