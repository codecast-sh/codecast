import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";

// The rows a list names that the store lacks are asked for by id; here, nothing answers.
const realRuns = { ...(await import("../../../../../../hooks/useSyncRuns")) };
mock.module("../../../../../../hooks/useSyncRuns", () => ({ ...realRuns, useSyncRunsByIds: () => ({ ready: false }) }));
const { FlowActivity } = await import("../FlowActivity");
import type { ActivityFilter } from "../FlowActivity";
import type { FlowRun } from "../../../../../../hooks/useFlowLibrary";
import { flowMapCount, type FlowMap } from "@codecast/shared/contracts/flowMap";
import { flowLoop, runsAtChecks, runsOfPeople } from "../../../../../../lib/line/flowLoop";

const NOW = 1_000_000_000;
const run = (id: string, slug: string, node: string) => ({ _id: id, status: "running", workflow_slug: slug, current_node_id: node, current_node_label: node, updated_at: NOW - 1000, created_at: NOW - 5000 }) as unknown as FlowRun;
const family = [run("a", "onefix", "build"), run("b", "onefix", "review"), { ...run("d", "onefix", "land"), status: "completed", updated_at: NOW - 3000 } as FlowRun, { ...run("e", "onefix", "check"), status: "failed", updated_at: NOW - 4000 } as FlowRun];
const atCheck = [run("b", "onefix", "review"), run("c", "change", "decide")];

// A stalled run outside the live flows (x), one the store does not hold yet (gone), and the family's own.
const stalledOff = { ...run("x", "plain", "queue"), updated_at: NOW - 9 * 3_600_000 } as FlowRun;
const byId = new Map([...family, ...atCheck, stalledOff].map((r) => [r._id, r]));
const map = {
  lanes: [{ key: "onefix", label: "Union fix", workflowId: "w", kind: "spine", sources: [], steps: [
    { id: "build", label: "Build", running: 1, stalled: 0, waiting: 0, runs: [{ id: "a", stand: "moving" }] },
    { id: "review", label: "Review", running: 1, stalled: 1, waiting: 0, runs: [{ id: "b", stand: "stalled" }] },
  ] }],
  off: { running: 2, stalled: 2, steps: [{ id: "queue", label: "Queue", running: 2, stalled: 2, waiting: 1, runs: [{ id: "x", stand: "stalled" }, { id: "gone", stand: "stalled" }, { id: "c", stand: "waiting" }] }] },
} as unknown as FlowMap;

const draw = (filter: ActivityFilter, o: { map?: FlowMap | null; lane?: string | null; at?: string | null } = {}) => new JSDOM(renderToStaticMarkup(
  <MemoryRouter><FlowActivity runs={family} byId={byId} map={o.map ?? null} lane={o.lane ?? null} at={o.at ?? null} atCheck={atCheck} landing={[]} flowLabel={() => null} now={NOW} href={() => "/x"} filter={filter} onFilter={() => {}} /></MemoryRouter>,
)).window.document;
const listed = (doc: Document) => [...doc.querySelectorAll("[data-flow-activity-run]")].map((a) => a.getAttribute("data-flow-activity-run"));
const total = (doc: Document) => Number(doc.querySelector("[data-flow-activity-n]")?.getAttribute("data-flow-activity-n"));

describe("the Flows stage's run list", () => {
  test("At a check lists the runs standing at a check, from any flow, as the Checks count counts them", () => {
    const doc = draw("check");
    expect(doc.querySelector('[data-flow-activity-filter="check"]')?.getAttribute("aria-selected")).toBe("true");
    expect([...doc.querySelectorAll("[data-flow-activity-run]")].map((a) => a.getAttribute("data-flow-activity-run"))).toEqual(["b", "c"]);
  });

  test("All lists the live flows' own runs", () => {
    expect([...draw("all").querySelectorAll("[data-flow-activity-run]")].map((a) => a.getAttribute("data-flow-activity-run"))).toEqual(["a", "b", "d", "e"]);
  });

  test("In flight lists only what the Build stage counts: running, on a person or stalled, never failed or finished", () => {
    const doc = draw("flight");
    expect(doc.querySelector('[data-flow-activity-filter="flight"]')?.getAttribute("aria-selected")).toBe("true");
    expect([...doc.querySelectorAll("[data-flow-activity-run]")].map((a) => a.getAttribute("data-flow-activity-run"))).toEqual(["a", "b"]);
  });

  test("Stalled lists exactly the runs the flow map counted, outside the live flows too, so the header's count is the list's", () => {
    const doc = draw("stalled", { map });
    expect(total(doc)).toBe(flowMapCount(map, { stand: "stalled" }));
    expect(listed(doc).sort()).toEqual(["b", "x"]);
    // The third is still on its way from the server, and says so.
    expect(doc.querySelector("[data-flow-activity-loading]")?.getAttribute("data-flow-activity-loading")).toBe("1");
  });

  test("a flow's count opens that flow's runs, and a station's chip that station's", () => {
    expect(listed(draw("stalled", { map, lane: "onefix" }))).toEqual(["b"]);
    expect(listed(draw("stalled", { map, lane: "off" })).sort()).toEqual(["x"]);
    const atQueue = draw("flight", { map, lane: "off", at: "queue" });
    expect(total(atQueue)).toBe(flowMapCount(map, { lane: "off", at: "queue" }));
    expect(listed(draw("you", { map, lane: "off" }))).toEqual(["c"]);
  });

  test("the filter a count names stays picked when it lists nothing, never falling back to All", () => {
    const doc = draw("stalled", { map: { ...map, lanes: [], off: { running: 0, stalled: 0, steps: [] } } as unknown as FlowMap });
    expect(doc.querySelector('[data-flow-activity-filter="stalled"]')?.getAttribute("aria-selected")).toBe("true");
    expect(listed(doc)).toEqual([]);
  });
});

describe("the Loop's person counts open exactly the runs they count", () => {
  const flow = (slug: string, takes: string[], stations: Array<{ id: string; kind: string }>) => ({ slug, label: slug, takes, stations }) as any;
  const library = [
    { ...flow("change", ["branch", "task"], [{ id: "check", kind: "segment" }]), uses: ["review", "decide", "ship"] },
    flow("onefix", ["task"], [{ id: "build", kind: "agent" }]),
    flow("review", ["branch"], [{ id: "review", kind: "agent" }]),
    flow("decide", ["branch"], [{ id: "decide", kind: "person" }]),
  ];
  const lane = { lanes: [{ key: "onefix", steps: [] }], off: { steps: [] }, sources: [], header: { problemsOpen: 0 } } as unknown as FlowMap;
  const at = (id: string, status: string, node: string, slug = "change") => ({ ...run(id, slug, node), status }) as FlowRun;
  const runs = [at("p1", "running", "review__review"), at("p2", "paused", "decide__decide"), at("p3", "pending", "check"), at("p4", "completed", "ship"), at("l1", "paused", "build", "onefix")];
  const loop = flowLoop({ map: lane, runs, library, owned: [], deploys: [], queued: 0, now: NOW });
  const people = runsOfPeople(runs, library, lane);
  const checks = runsAtChecks(runs, library);
  const drawIn = (filter: ActivityFilter, poolLane: string, station: string | null = null) => new JSDOM(renderToStaticMarkup(
    <MemoryRouter><FlowActivity runs={family} byId={byId} map={lane} lane={poolLane} at={station} atCheck={checks} landing={[]} people={people} flowLabel={() => null} now={NOW} href={() => "/x"} filter={filter} onFilter={() => {}} /></MemoryRouter>,
  )).window.document;

  test("a person's running and on a person list their runs; a check's on a person lists the runs paused there", () => {
    expect(listed(drawIn("running", "people")).sort()).toEqual(["p1", "p3"]);
    expect(total(drawIn("running", "people"))).toBe(loop.person.running);
    expect(listed(drawIn("you", "people"))).toEqual(["p2"]);
    expect(total(drawIn("you", "people"))).toBe(loop.person.waiting);
    const decide = loop.checks.find((c) => c.slug === "decide")!;
    expect(listed(drawIn("you", "checks", "decide"))).toEqual(["p2"]);
    expect(total(drawIn("you", "checks", "decide"))).toBe(decide.waiting);
  });
});

describe("a list narrowed to a flow or a station is narrowed under every filter", () => {
  const other = [{ ...run("o1", "judge", "review"), status: "failed", updated_at: NOW - 2000 } as FlowRun, run("o2", "judge", "build")];
  // FlowsStage hands the rail the flow's own runs for a flow lane; the station narrows here, under every filter.
  const drawFor = (filter: ActivityFilter, runs: FlowRun[], at: string | null) => new JSDOM(renderToStaticMarkup(
    <MemoryRouter><FlowActivity runs={runs} byId={byId} map={null} lane="onefix" at={at} narrowed="Union fix" atCheck={atCheck} landing={[]} flowLabel={() => null} now={NOW} href={() => "/x"} filter={filter} onFilter={() => {}} /></MemoryRouter>,
  )).window.document;

  test("Failed and All under a flow's chip list only that flow's runs, at its station when one is named", () => {
    expect(listed(drawFor("failed", family, null))).toEqual(["e"]);
    expect(listed(drawFor("all", family, null)).includes("o1")).toBe(false);
    expect(listed(drawFor("all", [...family, ...other], "review")).sort()).toEqual(["b", "o1"]);
    expect(listed(drawFor("all", family, "build"))).toEqual(["a"]);
    expect(total(drawFor("failed", family, "build"))).toBe(0);
  });

  test("a run of a change opens the run, and the change it names opens the change", () => {
    const own = { ...run("a", "onefix", "build"), change_short_id: "chg-4", change_title: "Keep drafts", task_short_id: "ct-7" } as FlowRun;
    const at = (r: FlowRun) => new JSDOM(renderToStaticMarkup(<MemoryRouter><FlowActivity runs={[r]} byId={new Map([[r._id, r]])} map={null} lane={null} at={null} atCheck={[]} landing={[]} flowLabel={() => null} now={NOW} href={() => "/run"} filter="all" onFilter={() => {}} /></MemoryRouter>)).window.document;
    const doc = at(own);
    expect(doc.querySelector("[data-flow-activity-run]")!.getAttribute("href")).toBe("/run");
    expect(doc.querySelector('a[href="/changes/chg-4"]')!.textContent).toBe("chg-4");
    expect(doc.querySelector("a a")).toBeNull();
    expect(at({ ...own, change_short_id: undefined, change_title: undefined } as FlowRun).querySelectorAll("a").length).toBe(1);
  });
});
