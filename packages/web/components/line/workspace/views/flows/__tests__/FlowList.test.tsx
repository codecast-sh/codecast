import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { flowMapCount, type FlowMap } from "@codecast/shared/contracts/flowMap";
import { FlowList } from "../FlowList";
import { lineSelectionSearch, readLineSelection, type LineSelectionPatch } from "../../../../../../lib/line/lineWorkspaceUrl";

// Union's shape on the day of the browser pass: one flow with work at three stations, and runs outside the live flows.
const step = (id: string, label: string, running: number, stalled: number, waiting: number) => ({ id, label, running, stalled, waiting });
const map = {
  lanes: [{ key: "onefix", label: "Union fix", workflowId: "w", kind: "spine", sources: ["a"], steps: [step("queue", "Queue", 22, 22, 0), step("build", "Build", 5, 4, 0), step("ready", "Ready to land", 1, 1, 0)] }],
  off: { running: 41, stalled: 41, steps: [step("queue", "Queue", 20, 20, 10), step("decide", "Decide", 7, 7, 21), step("fix", "Fix", 14, 14, 0)] },
  sources: [{ key: "x", route: "unfiled" }],
} as unknown as FlowMap;

const href = (p: LineSelectionPatch) => `/flows${lineSelectionSearch(new URLSearchParams(), p)}`;
const doc = new JSDOM(renderToStaticMarkup(<FlowList map={map} drawn="onefix" select={() => {}} href={href} />)).window.document;
const sel = (a: Element | null | undefined) => readLineSelection(new URL(a?.getAttribute("href") ?? "", "https://x").searchParams);
const row = (lane: string) => doc.querySelector(`[data-flow-lane="${lane}"]`)!;

describe("the Flows list: every count opens the runs it counts", () => {
  test("no number in the list is a dead end", () => {
    const loose = [...doc.querySelectorAll("b.lw-num")].filter((b) => !b.closest("a") && !b.closest("h2"));
    expect(loose.map((b) => b.parentElement?.outerHTML)).toEqual([]);
  });

  for (const lane of ["onefix", "off"]) {
    test(`${lane}: running, on a person and stalled open that flow's runs under that filter, and each count is the list's`, () => {
      const figs = [...row(lane).querySelectorAll(".fs-row-figs a")].map((a) => {
        const s = sel(a);
        return { words: a.textContent?.replace(/^\d+ /, ""), n: Number(a.querySelector("b")?.textContent), activity: s.activity, lane: s.lane, at: s.at };
      });
      const stand = { running: "running", "on a person": "waiting", stalled: "stalled" } as const;
      for (const f of figs) {
        expect(f.lane).toBe(lane);
        expect(f.at).toBeNull();
        expect(f.n).toBe(flowMapCount(map, { lane, stand: stand[f.words as keyof typeof stand] }));
      }
      expect(figs.map((f) => f.activity)).toEqual(lane === "off" ? ["running", "you", "stalled"] : ["running", "stalled"]);
    });

    test(`${lane}: each station's chip opens the runs standing at it, its number theirs`, () => {
      const chips = [...row(lane).querySelectorAll("a[data-flow-step]")];
      expect(chips.length).toBeGreaterThan(0);
      for (const a of chips) {
        const s = sel(a);
        expect([s.activity, s.lane, s.at]).toEqual(["flight", lane, a.getAttribute("data-flow-step")]);
        expect(Number(a.querySelector("b")?.textContent)).toBe(flowMapCount(map, { lane, at: s.at }));
      }
    });
  }

  test("Not filed opens Signals narrowed to the sources that file nothing", () => {
    expect(sel(row("unfiled").querySelector("a"))).toMatchObject({ view: "signals", show: "unfiled" });
  });
});
