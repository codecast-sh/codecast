import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";
import { FlowLoop } from "../FlowLoop";
import type { FlowLoop as Loop } from "../../../../../../lib/line/flowLoop";
import { lineSelectionSearch, type LineSelectionPatch } from "../../../../../../lib/line/lineWorkspaceUrl";

const loop: Loop = {
  rules: { sources: { feeds: 25, silent: 4, unfiled: 1 }, owners: { roles: 1, projects: 1 }, skills: { prompts: 4 }, gates: { checks: 2, people: 1 }, autonomy: { merging: 0, roles: 1 } },
  signals: { today: 42, top: [] },
  problems: { open: 17, queued: 5 },
  person: { running: 1, waiting: 3 },
  // Running holds the stalled ones (FlowMapStep.running).
  line: { running: 6, waiting: 2, stalled: 4 },
  checks: [{ slug: "review", label: "Review", person: false, at: 2, waiting: 0 }, { slug: "decide", label: "Decide", person: true, at: 1, waiting: 1 }],
  ship: { landing: 45, going: 2, liveToday: 7, failedToday: 30, watching: 6 },
  back: { regressed: 1, reopened: 0 },
  decisions: { you: 1, team: 0 },
};

const href = (p: LineSelectionPatch) => `/flows${lineSelectionSearch(new URLSearchParams(), p)}`;
const html = renderToStaticMarkup(
  <MemoryRouter><FlowLoop loop={loop} rates={null} href={href} select={() => {}} liveKey={null} onRuns={() => {}} /></MemoryRouter>,
);
const doc = new JSDOM(html).window.document;
const params = (a: Element | undefined | null) => Object.fromEntries(new URL(a?.getAttribute("href") ?? "", "https://x").searchParams);
const figure = (words: string) => [...doc.querySelectorAll("a.lp-fig")].find((a) => a.textContent?.trim().endsWith(words));

describe("the Loop view's stage strip", () => {
  test("each stage is a link carrying the count it opens, repeating the number drawn below", () => {
    const stages = [...doc.querySelectorAll("[data-loop-stage]")].map((a) => [a.getAttribute("data-loop-stage"), a.querySelector("b")?.textContent, params(a)]);
    expect(stages).toEqual([
      ["Signals", "42", { view: "signals" }],
      ["Triage", "17", { view: "problems" }],
      // In flight is running plus waiting: running already holds the 4 stalled.
      ["Build", "8", { view: "line", mode: "map", activity: "flight", lane: "live" }],
      ["Checks", "3", { view: "line", mode: "map", activity: "check" }],
      ["Ship and watch", "6", { view: "shipped" }],
    ]);
  });
});

describe("every count on the Loop opens the list it counts", () => {
  test("no number is a dead end", () => {
    // Rates are measurements, not lists; every other number sits inside a link.
    const loose = [...doc.querySelectorAll("b.lw-num")].filter((b) => !b.closest("a") && !b.closest("[data-loop-rates], [data-loop-miss]"));
    expect(loose.map((b) => b.parentElement?.textContent)).toEqual([]);
  });

  test("silent and not filed open Signals narrowed to those sources; feeds opens them all", () => {
    expect(params(figure("silent"))).toEqual({ view: "signals", show: "silent" });
    expect(params(figure("not filed"))).toEqual({ view: "signals", show: "unfiled" });
    expect(params(figure("feeds"))).toEqual({ view: "signals" });
  });

  test("the line's stalled and running open the live family's runs at that filter", () => {
    expect(params(figure("stalled"))).toEqual({ view: "line", mode: "map", activity: "stalled", lane: "live" });
    expect(params([...doc.querySelectorAll(".lp-lane[data-lane=line] a.lp-fig")].find((a) => a.textContent?.endsWith("running")))).toEqual({ view: "line", mode: "map", activity: "running", lane: "live" });
  });

  test("waiting to merge opens the landing runs; each deploy figure opens its deploys, not the Deploys page whole", () => {
    expect(params(figure("waiting to merge"))).toEqual({ view: "line", mode: "map", activity: "land" });
    expect(params(figure("going out"))).toEqual({ view: "deploys", show: "going" });
    expect(params(figure("live today"))).toEqual({ view: "deploys", show: "live" });
    expect(params(figure("failed"))).toEqual({ view: "deploys", show: "failed" });
  });

  test("a check's count opens the runs at that check", () => {
    const here = [...doc.querySelectorAll(".lp-check a.lp-fig")].filter((a) => a.textContent?.endsWith("here"));
    expect(here.map((a) => [a.querySelector("b")?.textContent, params(a)])).toEqual([
      ["2", { view: "line", mode: "map", activity: "check", at: "review" }],
      ["1", { view: "line", mode: "map", activity: "check", at: "decide" }],
    ]);
  });

  test("on a person opens the runs waiting on one, where it counted them; a person's running opens their runs", () => {
    const fig = (sel: string, words: string) => params([...doc.querySelectorAll(`${sel} a.lp-fig`)].find((a) => a.textContent?.trim().endsWith(words)));
    expect(fig(".lp-lane[data-lane=person]", "running")).toEqual({ view: "line", mode: "map", activity: "running", lane: "people" });
    expect(fig(".lp-lane[data-lane=person]", "on a person")).toEqual({ view: "line", mode: "map", activity: "you", lane: "people" });
    expect(fig(".lp-lane[data-lane=line]", "on a person")).toEqual({ view: "line", mode: "map", activity: "you", lane: "live" });
    expect(fig(".lp-check[data-person]", "on a person")).toEqual({ view: "line", mode: "map", activity: "you", lane: "checks", at: "decide" });
  });

  test("queued opens the live flow's queue on the Flows view, not every problem not started", () => {
    const q = figure("queued")!.getAttribute("href")!;
    expect(q.endsWith("#fs-queue")).toBe(true);
    expect(params(figure("queued"))).toEqual({ view: "line", mode: "map", activity: "all" });
  });
});
