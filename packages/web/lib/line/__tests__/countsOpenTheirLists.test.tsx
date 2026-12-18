// ct-59105: every count and status label on the Flows pages opens exactly the list it counts, filtered, from an
// address; and a fact shown in two places is one number, read by one function.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";
import { flowMapCount, type FlowMap, type FlowMapSource } from "@codecast/shared/contracts/flowMap";
import { pipelineFigures, signalCounts, signalsIn, SIGNAL_SHOWS, type SignalShow } from "../pipeline";
import { flowLoop, deploysIn, runsLanding, DEPLOY_SHOWS } from "../flowLoop";
import { flowsStrip } from "../flowsNav";
import { lineSelectionSearch, readLineSelection, type LineSelectionPatch } from "../lineWorkspaceUrl";
import { pipelineHref, readPipelinePlace, targetsIn, TARGET_SHOWS, type PipelineModel } from "../pipelineModel";
import { checkoutsSummary, stuckCheckouts } from "../checkoutsModel";
import { Figures } from "../../../components/line/pipeline/PipelineStages";

const NOW = 1_800_000_000_000;
const src = (key: string, state: FlowMapSource["state"], route: string) => ({ key, label: key, state, route, today: 1 }) as unknown as FlowMapSource;
// The day of the browser pass: 25 sources, 4 silent, 4 more quiet, 1 that files nothing, 1 whose problems run off the flow.
const sources = [
  ...Array.from({ length: 4 }, (_, i) => src(`silent${i}`, "stopped", "onefix")),
  ...Array.from({ length: 4 }, (_, i) => src(`quiet${i}`, "quiet", "onefix")),
  src("unfiled", "stopped", "unfiled"),
  src("off", "flowing", "off"),
  ...Array.from({ length: 15 }, (_, i) => src(`ok${i}`, "flowing", "onefix")),
];
const step = (id: string, running: number, stalled: number, waiting: number) => ({ id, label: id, running, stalled, waiting });
const map = {
  workspace: "team:t", rolledAt: NOW, sources, shipped: [],
  liveFlow: { id: "lf", workflowId: "w", label: "Union fix", on: true, hold: null, cap: null, handsToday: 0, running: 28, stalled: 27, queued: 0, finishedToday: 0 },
  lanes: [{ key: "onefix", label: "Union fix", workflowId: "w", kind: "spine", sources: [], steps: [step("queue", 22, 22, 0), step("build", 5, 4, 0), step("ready", 1, 1, 0)] }],
  off: { running: 41, stalled: 41, steps: [step("queue", 20, 20, 10), step("decide", 7, 7, 21), step("fix", 14, 14, 0)] },
  header: { problemsOpen: 3, problemsScored: 1, decisionsForYou: 0, decisionsForTeam: 0, watching: 2, regressed: 1 },
} as unknown as FlowMap;

const href = (p: LineSelectionPatch) => `/flows${lineSelectionSearch(new URLSearchParams(), p)}`;
const sel = (h: string) => readLineSelection(new URL(h, "https://x").searchParams);
const numberIn = (words: string) => Number(words.match(/^[\d,]+/)?.[0].replace(/,/g, ""));

describe("one fact, one number", () => {
  test("the strip's feeds and silent are the Loop's, both read through signalCounts", () => {
    const figures = pipelineFigures(map, { mine: 4, team: 6 });
    const loop = flowLoop({ map, runs: [], library: [], owned: [], deploys: [], queued: 0, now: NOW });
    const silentWords = figures.signals.state.find((s) => s.words.endsWith("silent"))!.words;
    expect(figures.signals.n).toBe(loop.rules.sources.feeds);
    expect(numberIn(silentWords)).toBe(loop.rules.sources.silent);
    expect(loop.rules.sources).toEqual({ feeds: 25, silent: 4, unfiled: 1 });
  });

  test("each state's count is the length of the list its filter shows", () => {
    const c = signalCounts(sources);
    for (const show of SIGNAL_SHOWS) expect(c[show]).toBe(signalsIn(sources, show).length);
    expect(signalsIn(sources, null).length).toBe(c.total);
  });
});

describe("the strip under the Flows title", () => {
  const strip = flowsStrip(pipelineFigures(map, { mine: 4, team: 6 }), (st) => `/flows?view=${st}`, href);
  const fig = (key: string) => strip.find((f) => f.key === key)!;

  test("stalled opens the run list at Stalled, every flow, its count the list's", () => {
    const stalled = fig("flows").states.find((s) => s.words.endsWith("stalled"))!;
    expect(sel(stalled.href)).toMatchObject({ view: "line", mode: "map", activity: "stalled", lane: null, at: null });
    expect(numberIn(stalled.words)).toBe(flowMapCount(map, { stand: "stalled" }));
  });

  test("running opens the running runs, its count the list's", () => {
    expect(sel(fig("flows").href)).toMatchObject({ activity: "running", lane: null });
    expect(fig("flows").n).toBe(flowMapCount(map, { stand: "running" }));
  });

  test("watching and regressed open Shipped at that state", () => {
    const f = pipelineFigures({ ...map, header: { ...map.header, watching: 3, regressed: 1 } } as typeof map, { mine: 0, team: 0 });
    const shipped = flowsStrip(f, (st) => `/flows?view=${st}`, href).find((x) => x.key === "shipped")!;
    expect(sel(shipped.href)).toMatchObject({ view: "shipped", show: "watching" });
    expect(shipped.states.map((s) => [s.words, sel(s.href).view, sel(s.href).show])).toEqual([["1 regressed", "shipped", "regressed"]]);
  });

  test("for you opens the flows' decisions on Mine, for the team on Team: the lists their counts count", () => {
    expect(fig("decisions").href).toBe("/decisions?source=flows");
    expect(fig("decisions").n).toBe(4);
    expect(fig("decisions").states).toEqual([{ words: "6 for the team", bad: false, href: "/decisions?tab=team&source=flows" }]);
  });

  test("silent and not filed open Signals narrowed to those sources, each count the list's", () => {
    for (const s of fig("signals").states) {
      const show = sel(s.href).show as SignalShow;
      expect(sel(s.href).view).toBe("signals");
      expect(numberIn(s.words)).toBe(signalsIn(sources, show).length);
    }
    expect(fig("signals").states.map((s) => sel(s.href).show)).toEqual(["silent", "unfiled", "off"]);
  });
});

describe("the Loop's ship counts", () => {
  const deploys = [
    { status: "live", live_at: NOW - 3_600_000, created_at: NOW - 4_000_000 },
    { status: "failed", created_at: NOW - 3_600_000 },
    { status: "failed", created_at: NOW - 3 * 86_400_000 },
    { status: "running", created_at: NOW - 60_000 },
  ];
  const runs = [
    { _id: "r1", status: "running", current_node_id: "land" },
    { _id: "r2", status: "paused", current_node_id: "ship__merge" },
    { _id: "r3", status: "completed", current_node_id: "land" },
    { _id: "r4", status: "running", current_node_id: "deploy" },
  ];
  const loop = flowLoop({ map, runs, library: [], owned: [], deploys, queued: 0, now: NOW });

  test("going out, live today and failed are the lengths of the deploy lists they open", () => {
    expect(DEPLOY_SHOWS.map((s) => deploysIn(deploys, s, NOW).length)).toEqual([loop.ship.going, loop.ship.liveToday, loop.ship.failedToday]);
    expect([loop.ship.going, loop.ship.liveToday, loop.ship.failedToday]).toEqual([1, 1, 1]);
  });

  test("waiting to merge is the length of the Landing run list", () => {
    expect(runsLanding(runs).map((r) => r._id)).toEqual(["r1", "r2"]);
    expect(loop.ship.landing).toBe(2);
  });
});

describe("the address carries the run list's narrowing", () => {
  test("lane and at round-trip, and the run list keeps them", () => {
    const h = href({ view: "line", mode: "map", activity: "stalled", lane: "off", at: "queue" });
    expect(sel(h)).toMatchObject({ activity: "stalled", lane: "off", at: "queue" });
    // Another view drops them.
    expect(sel(`/flows${lineSelectionSearch(new URL(h, "https://x").searchParams, { view: "problems" })}`)).toMatchObject({ activity: null, lane: null, at: null });
  });

  test("Signals and the deploy list keep their show filter", () => {
    expect(sel(href({ view: "signals", show: "silent" })).show).toBe("silent");
    expect(sel(href({ view: "deploys", show: "failed" })).show).toBe("failed");
  });
});

describe("a pipeline card's figures", () => {
  const target = (name: string, o: Record<string, unknown>) => ({ name, tone: "live", waiting: 0, ...o });
  const model = {
    repository: "union/mobile", name: "union-mobile",
    change: { inFlight: 3 },
    main: { waiting: 0, reading: false, targets: [
      target("web", { going: { deploy: "dp-1" } }),
      target("api", { going: { deploy: "dp-2", stuck: true }, tone: "stuck" }),
      target("ios", { tone: "failed", failed: { deploy: "dp-3" } }),
      target("android", {}),
    ] },
  } as unknown as PipelineModel;
  const checkouts = (["stuck", "stuck", "ok"] as const).map((state) => ({ device_id: "d", uncommitted: { total: 0 }, level: { state } })) as never[];
  const doc = new JSDOM(renderToStaticMarkup(<MemoryRouter><Figures model={model} stuckCheckouts={stuckCheckouts(checkouts).length} /></MemoryRouter>)).window.document;
  const figs = [...doc.querySelectorAll("a[data-rpl-fig]")].map((a) => ({ key: a.getAttribute("data-rpl-fig"), n: Number(a.querySelector("b")?.textContent), place: readPipelinePlace(new URL(a.getAttribute("href")!, "https://x").searchParams) }));

  test("every figure is a link to the pipeline page at the list it counts; nothing is a dead end, a zero is left out", () => {
    expect(doc.querySelectorAll(".rpl-figs > :not(a)").length).toBe(0);
    expect(figs.map((f) => f.key)).toEqual(["flight", "going", "stuck", "failed", "checkouts"]);
    expect(figs.find((f) => f.key === "flight")!.place.open).toBe("flight");
    expect(figs.find((f) => f.key === "checkouts")).toMatchObject({ n: 2, place: { checkouts: "stuck" } });
    expect(checkoutsSummary(checkouts as never).stuck).toBe(2);
  });

  test("each target figure's count is the length of the targets its drawer lists", () => {
    for (const show of TARGET_SHOWS) {
      const f = figs.find((x) => x.key === show)!;
      expect(f.place).toMatchObject({ open: "targets", targets: show });
      expect(f.n).toBe(targetsIn(model, show).length);
    }
  });

  test("a station's address round-trips", () => {
    const h = pipelineHref("union/mobile", { open: "station:change:land" });
    expect(readPipelinePlace(new URL(h, "https://x").searchParams).open).toBe("station:change:land");
    expect(pipelineHref("union/mobile")).toBe("/flows/pipeline?repo=union%2Fmobile");
  });
});
