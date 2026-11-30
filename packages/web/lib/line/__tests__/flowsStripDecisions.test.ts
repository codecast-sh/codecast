import { expect, test } from "bun:test";
import { flowsStrip } from "../flowsNav";
import type { PipelineStage, StageFigure } from "../pipeline";

// ct-103928: the Flows strip's decisions figure counts the decisions waiting for the viewer ("20 for you"),
// so pressing it must open those decisions, not the team's tab of the Decisions page.
const fig = (n: number | null, unit: string, state: StageFigure["state"] = []): StageFigure => ({ n, unit, state });
const figures: Record<PipelineStage, StageFigure> = {
  decisions: fig(20, "for you"),
  volume: fig(1, "in today"),
  signals: fig(1, "feeds"),
  problems: fig(1, "open"),
  flows: fig(1, "running"),
  shipped: fig(1, "watching"),
};

test("the 'for you' decisions figure opens the viewer's own decisions, not the team's", () => {
  const d = flowsStrip(figures, (st) => `/flows?view=${st}`).find((f) => f.key === "decisions")!;
  expect(d.unit).toBe("for you");
  const url = new URL(d.href, "https://x.test");
  expect(url.pathname).toBe("/decisions");
  expect(url.searchParams.get("tab")).not.toBe("team");
});
