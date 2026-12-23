// The Flows page of a workspace whose repository has its own `change` (FlowsView): the list, its Default and counts, and
// the flow's own page, whose one stage says what its driver does.
import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/flows", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const realSyncCollection = { ...(await import("../../../../../../hooks/useSyncCollection")) };
mock.module("../../../../../../hooks/useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({ ready: true }) }));
const { useInboxStore } = await import("../../../../../../store/inboxStore");
const { FlowsView } = await import("../FlowsView");
const { FlowCard } = await import("../../../../widgets/FlowFence");

const WORDS = "One driver session pushes the change, has CI, an independent review and the prompt panel judge it, sends the builder one brief, and lands it";
const drive = {
  slug: "change", name: "change", kind: "line", label: "Drive", description: WORDS, takes: ["branch"],
  nodes: [
    { id: "start", label: "start", type: "start" },
    { id: "drive", label: "Drive", type: "agent", segment_entry: true, segment_flow: "drive", segment_description: "One session pushes" },
    { id: "drive__drive", label: "Drive the landing", type: "agent", segment: "drive", prompt: "You drive one landing." },
    { id: "done", label: "Merged", type: "exit" },
  ],
  edges: [{ from: "start", to: "drive__drive" }, { from: "drive__drive", to: "done" }],
};
const main = (repository: string, flows: any[]) => ({ _id: `main:team:t1:${repository}`, root: `main:${repository}`, repository, space: "team:t1", flows, updated_at: 1 });
const run = (id: string, repository?: string) => [id, { _id: id, workspace: "team:t1", status: "running", workflow_name: "change", created_at: 1, updated_at: 1, ...(repository ? { repository } : {}) }];
const seed = (rows: any[], runs: any[] = []) => useInboxStore.setState({ currentUser: { _id: "u1" }, teams: [{ _id: "t1", role: "admin" }], repoFlows: Object.fromEntries(rows.map((r) => [r._id, r])), workflowRuns: Object.fromEntries(runs) } as any);

async function page(item: string | null, look: (doc: HTMLElement) => void | Promise<void>) {
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  const props = { selection: { item }, select: () => {}, href: () => "/x", space: "team:t1", workspace: { names: new Map(), now: 10 }, model: {} } as any;
  await act(async () => root.render(<MemoryRouter><FlowsView {...props} /></MemoryRouter>));
  try { await look(el); } finally { await act(async () => root.unmount()); }
}
const row = (el: HTMLElement, slug: string) => el.querySelector(`[data-library-flow="${slug}"] [data-flow-row]`);

test("the list shows the repository's flow as the Default, with its runs, and no stock Ship", async () => {
  seed([main("union-ai/union-mobile", [drive])], [run("a", "union-ai/union-mobile"), run("b")]);
  await page(null, (el) => {
    const r = row(el, "change")!;
    expect(r.textContent).toContain("Drive");
    expect(r.querySelector("[data-flow-default]")).not.toBeNull();
    expect(r.querySelector("[data-flow-repository]")?.textContent).toBe("union-mobile");
    expect(r.textContent).toContain("2 running");
    expect([...el.querySelectorAll("[data-library-flow]")].filter((x) => x.textContent?.startsWith("Ship"))).toEqual([]);
  });
});

test("its page says the driver's work once, on the stage, and over the graph", async () => {
  seed([main("union-ai/union-mobile", [drive])]);
  await page("change", async (el) => {
    expect(el.querySelector(".flv-where")?.textContent).toBe("in union-ai/union-mobile");
    expect(el.querySelector("[data-flow-outline]")?.textContent).toContain(WORDS);
    expect(el.querySelector(".flv-desc")).toBeNull();
    await act(async () => (el.querySelector('[data-flow-mode="graph"]') as HTMLElement).click());
    expect(el.querySelector(".flv-desc")?.textContent).toBe(WORDS);
  });
});

test("two repositories: each flow is the Default where it runs, and opens at its own address", async () => {
  seed([main("union-ai/union-mobile", [drive]), main("acme/app", [{ ...drive, label: "Acme's" }])], [run("a", "union-ai/union-mobile")]);
  await page(null, (el) => {
    expect([...el.querySelectorAll("[data-library-flow] [data-flow-default]")].length).toBe(2);
    expect(row(el, "change@union-ai/union-mobile")?.textContent).toContain("1 running");
    expect(row(el, "change")?.textContent).not.toContain("running");
  });
  for (const [item, repo] of [["change@acme/app", "acme/app"], ["change@union-ai/union-mobile", "union-ai/union-mobile"]]) await page(item, (el) => { expect(el.querySelector(".flv-where")?.textContent).toBe(`in ${repo}`); });
});

test("a workspace with no repository flows reads the stock Ship", async () => {
  seed([]);
  await page(null, (el) => {
    expect(row(el, "change")?.textContent).toStartWith("Ship");
    expect(row(el, "change")?.querySelector("[data-flow-default]")).not.toBeNull();
    expect(el.querySelector("[data-flow-repository]")).toBeNull();
  });
});

test("the flow's card in a conversation says the words on the stage, and over its graph", async () => {
  seed([main("union-ai/union-mobile", [drive])]);
  useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><FlowCard slug="change" /></MemoryRouter>));
  expect(el.querySelector("[data-flow-open]")?.getAttribute("href")).toContain(encodeURIComponent("change@union-ai/union-mobile"));
  const says = () => el.textContent!.split(WORDS).length - 1;
  expect(says()).toBe(1);
  await act(async () => (el.querySelector('[data-flow-mode="graph"]') as HTMLElement).click());
  expect(says()).toBe(1);
  await act(async () => root.unmount());
});
