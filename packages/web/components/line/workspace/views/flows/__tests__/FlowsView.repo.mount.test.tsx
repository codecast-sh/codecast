// The Flows page of a workspace whose repository has its own `change` (FlowsView): the list, its Default and counts, and
// the flow's own page, whose one stage says what its driver does.
import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { MemoryRouter } from "react-router";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/flows", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, HTMLInputElement: dom.window.HTMLInputElement, CustomEvent: dom.window.CustomEvent, Event: dom.window.Event, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const realSyncCollection = { ...(await import("../../../../../../hooks/useSyncCollection")) };
mock.module("../../../../../../hooks/useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({ ready: true }) }));
const realPress = { ...(await import("../../../../../../hooks/usePressApproval")) };
mock.module("../../../../../../hooks/usePressApproval", () => ({ ...realPress, usePressApproval: () => ({ files: null, record: async () => ({ recorded: false, refused: null }) }) }));
const realQuery = { ...(await import("../../../../../../hooks/useQueryNoThrow")) };
mock.module("../../../../../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined }) }));
const realJourneyViewer = { ...(await import("../../../../../../hooks/useJourneyViewer")) };
mock.module("../../../../../../hooks/useJourneyViewer", () => ({ ...realJourneyViewer, useJourneyViewer: () => ({ id: "u1", ask: null }) }));
let owned: any[] = [];
mock.module("../../../../../../hooks/useOwnedFlows", () => ({ useOwnedFlows: () => owned }));
const { useInboxStore } = await import("../../../../../../store/inboxStore");
const { FlowsStage } = await import("../FlowsStage");
const { FlowsView } = await import("../FlowsView");
const { FlowPageContext } = await import("../../../../../../lib/line/flowPageContext");
const { default: FlowFence, FlowCard, FlowRunCard } = await import("../../../../widgets/FlowFence");
const { FlowEditCard } = await import("../../../../widgets/FlowEditCard");
const { EntityIdPill } = await import("../../../../../EntityIdPill");
const { MessageIdentity } = await import("../../../../../../lib/conversationBlockContexts");
const { ShipAgainButton } = await import("../../../../widgets/RunThroughFlow");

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
const seed = (rows: any[], runs: any[] = []) => useInboxStore.setState({ currentUser: { _id: "u1" }, teams: [{ _id: "t1", role: "admin", features: { line: true } }], repoFlows: Object.fromEntries(rows.map((r) => [r._id, r])), workflowRuns: Object.fromEntries(runs) } as any);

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

/** A session's card for a flow, and where its two links lead; each link's page is opened, and says whose flow it shows. */
async function cardLinks(slug: string, checkout: { repository: string; flows: any[] }) {
  const s = useInboxStore.getState() as any;
  const report = { _id: "c1", root: "/work", repository: checkout.repository, flows: checkout.flows, updated_at: 9 };
  useInboxStore.setState({ repoFlows: { ...s.repoFlows, c1: report }, sessions: { s1: { _id: "s1", git_root: "/work", git_remote_url: `git@github.com:${checkout.repository}.git`, team_id: "t1" } }, clientState: { ...s.clientState, ui: { active_team_id: "t1" } } } as any);
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><FlowCard slug={slug} conversationId="s1" /></MemoryRouter>));
  const name = el.querySelector(".lw-flow-name")?.textContent;
  const open = el.querySelector("[data-flow-open]")?.getAttribute("data-flow-open") ?? null;
  const base = el.querySelector("[data-flow-base]")?.getAttribute("data-flow-base") ?? null;
  const on = el.querySelector(".lw-flow-base")?.textContent ?? null;
  await act(async () => root.unmount());
  const shows = async (item: string | null) => { let where: string | null = null; if (item) await page(item, (p) => { where = p.querySelector(".flv-where")?.textContent ?? null; }); return where; };
  return { name, open: await shows(open), on, base: await shows(base) };
}
const UM = "union-ai/union-mobile";
const SITE = "union-ai/site";

test("a session's card opens the flow its own repository runs, and the one that flow extends", async () => {
  const careful = { ...drive, slug: "careful", name: "careful", label: "Careful", base: "change" };
  seed([main(UM, [drive]), main(SITE, [careful])]);
  expect(await cardLinks("change", { repository: SITE, flows: [careful] })).toEqual({ name: "Ship", open: "ships with codecast", on: null, base: null });
  expect(await cardLinks("careful", { repository: SITE, flows: [careful] })).toEqual({ name: "Careful", open: `in ${SITE}`, on: "on change", base: "ships with codecast" });
  const fast = { ...careful, slug: "fast", name: "fast" };
  seed([main(UM, [drive, fast]), main(SITE, [])]);
  expect(await cardLinks("fast", { repository: UM, flows: [drive, fast] })).toMatchObject({ open: `in ${UM}`, base: `in ${UM}` });
});

test("a session's card links nothing the page does not list", async () => {
  const newflow = { ...drive, slug: "newflow", name: "newflow", label: "New", base: "change" };
  seed([main(UM, [drive])]);
  // On its branch only, extending the change main has.
  expect(await cardLinks("newflow", { repository: UM, flows: [drive, newflow] })).toEqual({ name: "New", open: null, on: "on change", base: `in ${UM}` });
  // The stock Ship where every repository listed has its own.
  expect(await cardLinks("change", { repository: SITE, flows: [] })).toMatchObject({ name: "Ship", open: null });
});

test("a repository's flow reported by name alone keeps its place, and the page never says Ship runs there", async () => {
  seed([main(UM, [{ ...drive, label: "Union's", description: null, nodes: [], edges: [] }])], [run("a", UM)]);
  await page("change", (el) => {
    const r = row(el, "change");
    expect(el.querySelector(".flv-where")?.textContent).toBe(`in ${UM}`);
    expect(el.querySelector("[data-flow-no-steps]")).not.toBeNull();
    expect(r?.textContent ?? "").not.toContain("Ship");
  });
  await page(null, (el) => {
    expect(row(el, "change")?.textContent).toContain("1 running");
    expect(row(el, "change")?.querySelector("[data-flow-default]")).not.toBeNull();
    expect(row(el, "change@codecast")).toBeNull();
  });
});

const published = (id: string, slug: string, label: string, attrs = 'kind="line"') => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph ${slug} { graph [${attrs}, label="${label}", takes="branch"] }`, nodes: drive.nodes, edges: drive.edges, updated_at: 5 });
async function libraryCard(slug: string) {
  useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><FlowCard slug={slug} /></MemoryRouter>));
  const out = { name: el.querySelector(".lw-flow-name")?.textContent, open: el.querySelector("[data-flow-open]")?.getAttribute("data-flow-open") ?? null, text: el.textContent! };
  await act(async () => root.unmount());
  return out;
}

test("a published flow's card opens it while the page lists it, and links nothing once the team retired it", async () => {
  seed([]);
  // One that says no kind joins the page under the flow it extends.
  useInboxStore.setState({ workflows: { w1: published("w1", "old", "Old flow"), w2: published("w2", "careful", "Careful", 'extends="change"') } } as any);
  expect(await libraryCard("old")).toMatchObject({ name: "Old flow", open: "old" });
  expect(await libraryCard("careful")).toMatchObject({ name: "Careful", open: "careful" });
  useInboxStore.setState({ teams: [{ _id: "t1", role: "admin", retired_flows: ["old"] }] } as any);
  expect(await libraryCard("old")).toMatchObject({ name: "Old flow", open: null });
  useInboxStore.setState({ workflows: {} } as any);
});

test("the card of a flow with no steps says its description once", async () => {
  seed([main(UM, [{ ...drive, nodes: [], edges: [] }])]);
  expect((await libraryCard("change")).text.split(WORDS).length - 1).toBe(1);
});

test("Ship again through a flow whose steps are not held confirms first", async () => {
  const sent: string[] = [];
  const real = useInboxStore.getState().sendMessage;
  useInboxStore.setState({ sendMessage: (id: string) => { sent.push(id); } } as any);
  const el = document.getElementById("root")!;
  for (const [flow, asks] of [[{ ...drive, nodes: [], edges: [] }, true], [drive, false]] as const) {
    sent.length = 0;
    const root = createRoot(el);
    await act(async () => root.render(<MemoryRouter><ShipAgainButton flow={{ ...flow, where: "repo", workflowId: null, stations: [], ends: [], uses: [] } as any} conversationId="s1" sessionTitle="Fix" primary /></MemoryRouter>));
    await act(async () => (el.querySelector("[data-ship-again]") as HTMLElement).click());
    expect(sent).toEqual(asks ? [] : ["s1"]);
    expect(document.body.textContent!.includes("May be asked")).toBe(asks);
    await act(async () => root.unmount());
  }
  useInboxStore.setState({ sendMessage: real } as any);
});

/** What a node draws inside a message of a session of the site, whose repository runs the stock Ship beside union-mobile's own. */
async function inSiteSession(node: React.ReactNode, look: (el: HTMLElement) => void | Promise<void>, flows: any[] = []) {
  const s = useInboxStore.getState() as any;
  useInboxStore.setState({ repoFlows: { ...s.repoFlows, c1: { _id: "c1", root: "/work", repository: SITE, flows, updated_at: 9 } }, sessions: { s1: { _id: "s1", git_root: "/work", git_remote_url: `git@github.com:${SITE}.git`, team_id: "t1" } }, clientState: { ...s.clientState, ui: { active_team_id: "t1" } } } as any);
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><MessageIdentity.Provider value={{ conversationId: "s1", messageId: "m1" }}>{node}</MessageIdentity.Provider></MemoryRouter>));
  try { await look(el); } finally { await act(async () => root.unmount()); }
}

test("a flow a message names, as a fence or a reference, is the one that session's repository runs", async () => {
  seed([main(UM, [drive]), main(SITE, [])]);
  await inSiteSession(<FlowFence code='{"flow":"change"}' />, (el) => {
    expect(el.querySelector(".lw-flow-name")?.textContent).toBe("Ship");
    expect(el.querySelector("[data-flow-open]")?.getAttribute("data-flow-open")).toBe("change@codecast");
  });
  await inSiteSession(<EntityIdPill shortId="flow:change" type="flow" />, (el) => {
    expect(el.textContent).toContain("Ship");
    expect(el.innerHTML).not.toContain("Drive");
  });
});

test("a step that runs another flow names the one its own repository has", async () => {
  const check = (label: string) => ({ ...drive, slug: "check", name: "check", kind: "segment", label });
  const careful = { ...drive, slug: "careful", name: "careful", label: "Careful", nodes: drive.nodes.map((n) => (n.segment_flow ? { ...n, segment_flow: "check" } : n)) };
  const ours = [careful, check("Site's check")];
  seed([main("acme/app", [check("Acme's check")]), main(SITE, ours)]);
  await inSiteSession(<FlowCard slug="careful" />, async (el) => {
    await act(async () => (el.querySelector('[data-flow-mode="graph"]') as HTMLElement).click());
    await act(async () => (el.querySelector('[data-fd-pick="drive"], [data-fd-open="drive"]') as HTMLElement).click());
    const runs = el.querySelector(".fsp-runs-flow")!;
    expect(runs.textContent).toContain("Site's check");
    expect(runs.textContent).not.toContain("Acme's");
  }, ours);
});

test("an edit with no graph of its own draws over the shipped flow, never another repository's", async () => {
  const edit = { flow: "change", base: "change", file: "x", graph_hash: "h1", changes: [], repository: UM } as any;
  seed([main(UM, [drive])]);
  await inSiteSession(<FlowEditCard edit={edit} />, (el) => {
    expect(el.textContent).not.toContain("Drive");
    expect(el.textContent).toContain("Verdicts");
  });
  // One that extends another flow of its repository draws over that one.
  await inSiteSession(<FlowEditCard edit={{ ...edit, flow: "fast" }} />, (el) => expect(el.textContent).toContain("Drive"));
});

const inTeam = () => useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
const tidyRow = (slug = "tidy", label = "Team tidy") => ({ ...published(`w-${slug}`, slug, label) });
const umTidy = { ...drive, slug: "tidy", name: "tidy", label: "UM tidy" };
const liveRow = (slug: string, label: string) => ({ _id: "lf1", workspace: "team:t1", team_id: "t1", flow: { id: `w-${slug}`, slug, label }, sources: null, on: true, caps: { hands_per_day: null }, hands_today: 0, load: { working: 0, cap: 1 }, waiting: null, watcher: null, changed_by: null, changed_at: 1, queue: [], running: [], hold: null });

test("Make live names the flow as the team's library does, so the server's row and a teammate's later move show", async () => {
  inTeam();
  const store = () => useInboxStore.getState() as any;
  seed([main(UM, [umTidy]), main(SITE, [])]);
  useInboxStore.setState({ workflows: { "w-tidy": tidyRow(), "w-other": tidyRow("other", "Other") }, liveFlows: { lf1: liveRow("other", "Other") } } as any);
  await page(null, async (el) => {
    await act(async () => (el.querySelector('[data-live-flow-make="tidy@published"]') as HTMLElement).click());
    await act(async () => (document.querySelector("[data-switch-confirm]") as HTMLElement).click());
  });
  expect(store().liveFlows.lf1.flow).toEqual({ id: "w-tidy", slug: "tidy", label: "Team tidy" });
  await act(async () => { store().syncTable("liveFlows", [liveRow("tidy", "Team tidy")]); });
  await act(async () => { store().syncTable("liveFlows", [liveRow("other", "Other")]); });
  expect(store().liveFlows.lf1.flow.label).toBe("Other");
  // With none live yet, the first start names it the same way.
  useInboxStore.setState({ liveFlows: {} } as any);
  await page(null, async (el) => {
    await act(async () => (el.querySelector('[data-live-flow-make="tidy@published"]') as HTMLElement).click());
    await act(async () => (document.querySelector("[data-switch-confirm]") as HTMLElement).click());
  });
  expect((Object.values(store().liveFlows)[0] as any).flow.slug).toBe("tidy");
  useInboxStore.setState({ workflows: {}, liveFlows: {} } as any);
});

test("a session's flow says the name it extends, and a repository's label only where that is the one flow of the name", async () => {
  inTeam();
  const session = { _id: "sf1", workspace: "team:t1", graph_hash: "h1", from: "graph", name: "quick", label: "Quick", kind: "line", base: "change", nodes: drive.nodes, edges: drive.edges, run_count: 1, by: [], sessions: [], last_at: 1, saved: null };
  const says = async () => { let t = ""; await page(null, (el) => { t = el.querySelector('[data-session-flow="sf1"] .flh-name span')?.textContent ?? ""; }); return t; };
  seed([main(UM, [drive]), main(SITE, [])]);
  useInboxStore.setState({ sessionFlows: { sf1: session } } as any);
  expect(await says()).toBe("extends change");
  seed([main(UM, [drive])]);
  expect(await says()).toBe("extends Drive");
  seed([]);
  expect(await says()).toBe("extends Ship");
  useInboxStore.setState({ sessionFlows: {} } as any);
});

test("a line's own page draws the library's flow its runs take, never a repository's copy of the name", async () => {
  inTeam();
  const owner = { handle: "lead", name: "Lead", short_id: "or-1" };
  owned = [{ owner, projects: [], on: true, steps: "tidy", merge: false, reviewAgent: null, deciderId: null }];
  const el = document.getElementById("root")!;
  const props = { selection: {}, select: () => {}, href: () => "/x", space: "team:t1", workspace: { names: new Map(), now: 10, needs: [], allRollups: [] }, model: {} } as any;
  // Union-mobile alone has a copy, then every repository does and the published one is off the library's list.
  for (const site of [[], [umTidy]]) {
    seed([main(UM, [umTidy]), main(SITE, site)]);
    useInboxStore.setState({ workflows: { "w-tidy": tidyRow() } } as any);
    const root = createRoot(el);
    await act(async () => root.render(<MemoryRouter><FlowPageContext.Provider value="lead"><FlowsView {...props} /></FlowPageContext.Provider></MemoryRouter>));
    expect(el.querySelector("[data-flow-overview] .flv-where")?.textContent).toBe("Team tidy");
    await act(async () => root.unmount());
  }
  owned = [];
  useInboxStore.setState({ workflows: {} } as any);
});

test("a saved flow's card opens the published one, and Save names what it extends as the library does", async () => {
  const session = { _id: "sf1", workspace: "team:t1", graph_hash: "h1", from: "graph", name: "tidy", label: "Tidy", kind: "line", base: null, nodes: [{ id: "x", label: "X", type: "agent" }], edges: [], run_count: 1, by: [], sessions: [], last_at: 1, saved: null };
  const ran = { ...run("r1", SITE)[1] as any, workflow_id: "wold", graph_hash: "h1", workflow_name: "quick" };
  const old = { ...published("wold", "quick", "Quick", 'draft="1", extends="change.cast"'), nodes: session.nodes, edges: [] };
  const card = async (look: (el: HTMLElement) => void | Promise<void>) => {
    const el = document.getElementById("root")!;
    const root = createRoot(el);
    await act(async () => root.render(<MemoryRouter><FlowRunCard runId="r1" /></MemoryRouter>));
    try { await look(el); } finally { await act(async () => root.unmount()); }
  };
  const sent: any[] = [];
  const real = (useInboxStore.getState() as any).saveSessionFlow;
  seed([main(UM, [drive, umTidy]), main(SITE, [])], [["r1", ran]]);
  useInboxStore.setState({ workflows: { "w-tidy": tidyRow(), wold: old }, sessionFlows: { sf1: session }, saveSessionFlow: (...a: any[]) => { sent.push(a); }, clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
  await card(async (el) => { await act(async () => (el.querySelector("[data-flow-save]") as HTMLElement).click()); });
  expect(sent).toEqual([["sf1", { variant_of: "change" }]]);
  useInboxStore.setState({ saveSessionFlow: real, sessionFlows: { sf1: { ...session, saved: { slug: "tidy", version: 2 } } } } as any);
  await card((el) => { expect(el.querySelector("[data-flow-saved]")?.getAttribute("href")).toContain(encodeURIComponent("tidy@published")); });
  // Every repository has its own copy: the saved one is off the page, and its name there is not it.
  seed([main(UM, [drive, umTidy]), main(SITE, [umTidy])], [["r1", ran]]);
  await card((el) => { expect(el.querySelector("[data-flow-saved]")?.textContent).toContain("Saved"); expect(el.querySelector("[data-flow-saved]")?.hasAttribute("href")).toBe(false); });
  useInboxStore.setState({ workflows: {}, sessionFlows: {} } as any);
});

test("the live flow's name in the page's head opens the published flow it runs, never the repository's copy", async () => {
  inTeam();
  seed([main(UM, [{ ...umTidy, nodes: [{ id: "x", label: "Other step", type: "agent" }], edges: [] }])]);
  useInboxStore.setState({ workflows: { "w-tidy": tidyRow() }, liveFlows: { lf1: liveRow("tidy", "Team tidy") } } as any);
  const opened: any[] = [];
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  const props = { selection: { landing: true, view: "line", mode: "map" }, select: (p: any) => { opened.push(p); }, href: () => "/x", space: "team:t1", workspace: { names: new Map(), now: 10, needs: [], allRollups: [], counts: {} }, model: { graph: { nodes: [], edges: [] }, steps: {} } } as any;
  await act(async () => root.render(<MemoryRouter><FlowsStage {...props} /></MemoryRouter>));
  await act(async () => (el.querySelector("[data-live-flow-open]") as HTMLElement).click());
  expect(opened).toEqual([{ view: "flows", item: "tidy@published", run: null }]);
  await act(async () => root.unmount());
  useInboxStore.setState({ workflows: {}, liveFlows: {} } as any);
});
