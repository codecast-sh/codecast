// A workspace's Flows page lists the flows its repositories run (hooks/useFlowLibrary.ts). Union's page showed
// codecast's stock Ship as its Default with 115 running, while its repository's own `change` (one driver session) was
// what every one of those runs ran.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { JSDOM } from "jsdom";
import type { RepoFlow } from "@codecast/shared/contracts/repoFlows";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The feeders are live Convex subscriptions; the hooks paint from the store, which is seeded directly.
const realSyncCollection = { ...(await import("../useSyncCollection")) };
mock.module("../useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({ ready: true }) }));

const { useInboxStore } = await import("../../store/inboxStore");
const { useFlowLibrary, useFlowPages } = await import("../useFlowLibrary");
const { useNamedFlow, useRunFlow } = await import("../useFlowObject");
const { appPool, defaultSlugsOf, workspaceRepoFlows } = await import("../../lib/line/flowPool");
const { flowLibrary, libraryEntry, spineOf } = await import("../../lib/line/flowLibrary");
const { repoFlowsReport } = await import("../../../cli/src/workflow/repoFlowsReport");
const { filePushBody } = await import("../../../cli/src/workflow/filePush");
const { SHIPPED_FLOWS } = await import("../../lib/line/shippedFlows.generated");

const UM = "union-ai/union-mobile";
const own = (slug: string, label: string, over: Partial<RepoFlow> = {}): RepoFlow => ({
  slug, name: slug, kind: "line", label, description: `${label}'s words`, takes: ["task", "branch"],
  nodes: [{ id: "start", label: "start", type: "start" }, { id: "drive", label: "Drive the landing", type: "agent" }, { id: "done", label: "Merged", type: "exit" }] as RepoFlow["nodes"],
  edges: [{ from: "start", to: "drive" }, { from: "drive", to: "done" }], ...over,
});
const main = (space: string, repository: string, flows: RepoFlow[]) => ({ _id: `main:${space}:${repository}`, root: `main:${repository}`, repository, space, flows, updated_at: 1 });
const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id, r]));
const run = (id: string, over: Record<string, unknown>) => ({ _id: id, workspace: "team:t1", status: "running", workflow_name: "change", created_at: 1, updated_at: 1, ...over });
const seed = (repoFlows: any[], runs: any[] = [], workflows: any[] = []) => useInboxStore.setState({ currentUser: { _id: "u1" }, teams: [{ _id: "t1" }], repoFlows: byId(repoFlows), workflowRuns: byId(runs), workflows: byId(workflows) } as any);

type Library = ReturnType<typeof useFlowLibrary>;
async function mounted<T>(read: () => T): Promise<T> {
  let out: T;
  const Probe = () => { out = read(); return null; };
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(React.createElement(Probe)));
  await act(async () => root.unmount());
  return out!;
}
const library = (space = "team:t1") => mounted<Library>(() => useFlowLibrary(space));
const lines = (l: Library) => l.lib.lines.map((e) => [e.flow.slug, e.flow.label, e.flow.where, e.flow.repository ?? null]);

beforeEach(() => seed([]));

describe("a workspace's flow library", () => {
  test("a repository's own change takes the stock one's place, with its runs", async () => {
    seed([main("team:t1", UM, [own("change", "Drive")])], [run("r1", { repository: UM }), run("r2", {})]);
    const l = await library();
    expect(lines(l).filter(([slug]) => slug === "change")).toEqual([["change", "Drive", "repo", UM]]);
    expect(l.flows.some((f) => f.slug === "change" && f.where === "shipped")).toBe(false);
    // A run from before runs said their repository counts on it too.
    expect(l.runsOf.get("change")?.map((r) => r._id).sort()).toEqual(["r1", "r2"]);
    // A flow named outside a session reads the same pool.
    useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
    expect((await mounted(() => useNamedFlow("change"))).flow).toMatchObject({ where: "repo", repository: UM });
  });

  test("a workspace whose repositories have no flows of their own reads the stock library", async () => {
    const l = await library();
    expect(l.flows.find((f) => f.slug === "change")).toMatchObject({ label: "Ship", where: "shipped" });
    expect(l.flows.every((f) => !f.repository)).toBe(true);
    // Another workspace's repository, and a checkout's own report, are not this one's.
    seed([main("team:t2", UM, [own("change", "Drive")]), { _id: "c1", root: "/um", repository: UM, flows: [own("change", "Old branch")], updated_at: 9 }]);
    expect((await library()).flows.find((f) => f.slug === "change")?.where).toBe("shipped");
  });

  test("two repositories' flows of one name are both there, each with its own runs", async () => {
    seed([main("team:t1", UM, [own("change", "Drive")]), main("team:t1", "acme/app", [own("change", "Acme's change"), own("tidy", "Tidy")])],
      [run("um", { repository: UM }), run("acme", { repository: "acme/app" }), run("other", { repository: "acme/none" })]);
    const l = await library();
    expect(lines(l).filter(([, , where]) => where === "repo")).toEqual([["change", "Acme's change", "repo", "acme/app"], [`change@${UM}`, "Drive", "repo", UM], ["tidy", "Tidy", "repo", "acme/app"]]);
    expect(l.runsOf.get("change")?.map((r) => r._id)).toEqual(["acme"]);
    expect(l.runsOf.get(`change@${UM}`)?.map((r) => r._id)).toEqual(["um"]);
    // A run of a third repository ran neither, and the page's totals still hold it.
    expect([...l.runsOf.values()].flat().map((r) => r._id).sort()).toEqual(["acme", "other", "um"]);
  });

  test("the stock flow stays beside a repository's own while another repository still runs it", async () => {
    const seg = SHIPPED_FLOWS.find((f) => f.slug === "change")!.nodes.find((n) => n.segment_flow)!.segment_flow!;
    const cut = { ...own("change", "Cut"), decided_from: "change" };
    seed([main("team:t1", UM, [own("change", "Drive")]), main("team:t1", "union-ai/site", []), main("team:t1", "union-ai/api", [cut])],
      [run("um", { repository: UM }), run("site", { repository: "union-ai/site" }), run("api", { repository: "union-ai/api" }), run("other", { repository: "acme/none" })]);
    const l = await library();
    expect(lines(l).filter(([slug]) => String(slug).startsWith("change"))).toEqual([["change", "Drive", "repo", UM], ["change@codecast", "Ship", "shipped", null]]);
    expect([...l.defaults].sort()).toEqual(["change", "change@codecast"]);
    expect(l.runsOf.get("change")?.map((r) => r._id)).toEqual(["um"]);
    expect(l.runsOf.get("change@codecast")?.map((r) => r._id).sort()).toEqual(["api", "site"]);
    // A segment one repository replaced: the stock flow's steps are still the stock segment.
    seed([main("team:t1", UM, [own(seg, "Our steps", { kind: "segment" })]), main("team:t1", "union-ai/site", [])]);
    const s = await library();
    expect(s.flows.find((f) => f.slug === "change")).toMatchObject({ where: "shipped" });
    expect(s.flows.find((f) => f.slug === "change")!.uses).toContain(`${seg}@codecast`);
    expect(s.flows.find((f) => f.slug === `${seg}@codecast`)?.where).toBe("shipped");
  });

  test("a flow the team published stays beside a repository's own copy while another repository still runs it", async () => {
    const tidy = own("tidy", "Tidy");
    const row = (id: string, slug: string, attrs: string, over = {}) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph g { graph [${attrs}, label="${slug}", takes="branch"] }`, nodes: tidy.nodes, edges: tidy.edges, updated_at: 5, ...over });
    const rows = [row("w1", "tidy", 'kind="line"'), row("w2", "tidier", 'kind="line", extends="tidy.cast"')];
    const runs = [run("um", { repository: UM, workflow_name: "tidy", workflow_id: "w1" }), run("site", { repository: "union-ai/site", workflow_name: "tidy", workflow_id: "w1" })];
    const ofTidy = (l: Library) => l.flows.filter((f) => (f.runs_as ?? f.slug) === "tidy").map((f) => [f.slug, f.where, (l.runsOf.get(f.slug) ?? []).map((r) => r._id)]);
    seed([main("team:t1", UM, []), main("team:t1", "union-ai/site", [])], runs, rows);
    expect(ofTidy(await library())).toEqual([["tidy", "team", ["um", "site"]]]);
    seed([main("team:t1", UM, [tidy]), main("team:t1", "union-ai/site", [])], runs, rows);
    const l = await library();
    expect(ofTidy(l).sort()).toEqual([["tidy", "repo", ["um"]], ["tidy@published", "team", ["site"]]]);
    // A published flow extending it extends the published one, and only one row offers Make live.
    expect(l.lib.lines.find((e) => e.flow.slug === "tidy@published")).toMatchObject({ live_id: "w1", variants: [{ flow: { slug: "tidier" } }] });
    expect(l.lib.lines.find((e) => e.flow.slug === "tidy")?.live_id).toBeNull();
    // The site run's card draws it and opens it.
    useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
    const pages = await mounted(() => { const { flow } = useRunFlow(runs[1] as any); return useFlowPages(flow, { run: runs[1] as any }); });
    expect(pages.page).toBe("tidy@published");
    // Once every repository has that same graph, there is nothing else to list.
    seed([main("team:t1", UM, [tidy]), main("team:t1", "union-ai/site", [tidy])], runs, rows);
    expect(ofTidy(await library()).map(([slug]) => slug)).toEqual(["tidy", `tidy@${UM}`]);
  });

  test("a published flow that is live is the spine, whatever kind it says it is, and its steps name what it runs", () => {
    const flow = own("tidy", "Tidy", { nodes: [{ id: "drive", label: "D", type: "agent" }, { id: "drive__x", label: "X", type: "agent" }] as any, edges: [] });
    const row = (kind: string) => ({ _id: "w1", workspace: "team:t1", slug: "tidy", name: "tidy", source: `digraph tidy { graph [${kind}label="Live"] }`, nodes: flow.nodes, edges: [] }) as any;
    const seg = { _id: "w9", workspace: "team:t1", slug: "drive", name: "drive", source: 'digraph drive { graph [kind="segment"] }', nodes: [{ id: "x", label: "X", type: "agent" }], edges: [] } as any;
    const repos = [{ repository: UM, flows: [flow, own("drive", "Drive", { kind: "segment" })] }, { repository: "union-ai/site", flows: [] }];
    const names = repos.map((r) => r.repository);
    for (const kind of ['kind="line", ', ""]) {
      const rows = [row(kind), seg];
      const spine = flowLibrary(appPool(rows, workspaceRepoFlows(repos), names), rows, { id: "w1", slug: "tidy" }, [], names).lines[0];
      expect(spine).toMatchObject({ spine: true, live_id: "w1", flow: { slug: "tidy@published", runs_as: "tidy", uses: ["drive@published"] } });
    }
  });

  test("a flow sits under the one it extends: its own repository's of that name, else the stock one", async () => {
    const variant = { _id: "w1", workspace: "team:t1", user_id: "u1", slug: "careful", name: "careful", source: 'digraph careful { graph [kind="line", label="Careful", extends="change.cast"] }', nodes: [{ id: "x", label: "X", type: "agent" }], edges: [], updated_at: 5 };
    seed([main("team:t1", UM, [own("change", "Drive"), own("um-fast", "Fast", { base: "change" })]), main("team:t1", "union-ai/site", [own("site-ship", "Site", { base: "change" })]), main("team:t1", "union-ai/web", [own("change", "Web"), own("web-fast", "Web fast", { base: "change" })])], [], [variant]);
    const l = await library();
    const under = (slug: string) => l.lib.lines.find((e) => e.flow.slug === slug)?.variants.map((v) => v.flow.slug).sort();
    expect(under("change")).toEqual(["um-fast"]);
    expect(under("change@union-ai/web")).toEqual(["web-fast"]);
    expect(under("change@codecast")).toEqual(["careful", "site-ship"]);
    expect(l.flows.find((f) => f.slug === "careful")?.base).toBe("change@codecast");
  });

  test("a run's card opens the flow its own repository runs", async () => {
    const drive = own("change", "Drive");
    const stock = SHIPPED_FLOWS.find((f) => f.slug === "change")!;
    const row = (id: string, g: { nodes: any; edges: any }) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug: "change", name: "change", source: 'digraph change { graph [kind="line", takes="branch"] }', nodes: g.nodes, edges: g.edges, updated_at: 5 });
    seed([main("team:t1", UM, [drive]), main("team:t1", "union-ai/site", []), main("team:t1", "union-ai/web", [own("change", "Web")])], [],
      [row("wstock", stock), row("wdrive", drive), row("wold", { nodes: [{ id: "x", label: "X", type: "agent" }], edges: [] })]);
    useInboxStore.setState({ clientState: { ...(useInboxStore.getState() as any).clientState, ui: { active_team_id: "t1" } } } as any);
    const of = async (workflow_id: string, repository: string) => { const { flow } = await mounted(() => useRunFlow(run("r", { workflow_id, repository }) as any)); return [flow?.slug, flow?.where]; };
    expect(await of("wstock", "union-ai/site")).toEqual(["change@codecast", "shipped"]);
    expect(await of("wdrive", UM)).toEqual(["change", "repo"]);
    // An older graph than the one listed: drawn as it ran, opening the same flow.
    expect(await of("wold", "union-ai/site")).toEqual(["change@codecast", "team"]);
    expect(await of("wold", "union-ai/web")).toEqual(["change@union-ai/web", "team"]);
    // A repository the page does not list has no flow to open there.
    expect(await of("wstock", "acme/none")).toEqual(["change", "pushed"]);
  });

  test("a stock flow the team retired does not come back beside a repository's own", async () => {
    seed([main("team:t1", UM, [own("change", "Drive")]), main("team:t1", "union-ai/site", [])]);
    useInboxStore.setState({ teams: [{ _id: "t1", retired_flows: ["change"] }] } as any);
    expect(lines(await library()).filter(([slug]) => String(slug).startsWith("change")).map(([slug]) => slug)).toEqual(["change"]);
  });

  test("a repository's flow is what it says it is, not what a published row of its name says", async () => {
    seed([main("team:t1", UM, [own("change", "Drive")])], [], [{ _id: "w1", workspace: "team:t1", user_id: "u1", slug: "change", name: "change", source: 'digraph change { graph [kind="line", extends="fix.cast"] }', nodes: [{ id: "x", label: "X", type: "agent" }], edges: [], updated_at: 5 }]);
    const e = (await library()).lib.lines.find((x) => x.flow.slug === "change");
    expect(e).toMatchObject({ base: null, flow: { label: "Drive", where: "repo" } });
    // Make live runs a published row, so an older graph under the name is not offered as this one.
    expect(e?.live_id).toBeNull();
  });

  test("a repository's flow keeps its place while a published row of its name is live, and one of its graph can go live", () => {
    const flow = own("change", "Drive");
    const row = (over = {}) => ({ _id: "w1", slug: "change", name: "change", source: 'digraph change { graph [kind="line"] }', nodes: flow.nodes, edges: flow.edges, ...over }) as any;
    const pool = appPool([], workspaceRepoFlows([{ repository: UM, flows: [flow] }]));
    const at = (r: any, live: any) => flowLibrary(pool, [r], live).lines.find((e) => e.flow.slug === "change");
    expect(at(row(), null)).toMatchObject({ live_id: "w1" });
    // The live flow runs its published graph, so an older one is listed as itself, with the mark.
    const old = row({ nodes: [{ id: "x", label: "X", type: "agent" }], edges: [] });
    expect(at(old, { id: "w1", slug: "change" })).toMatchObject({ spine: false, live_id: null, flow: { label: "Drive", repository: UM } });
    expect(spineOf(flowLibrary(pool, [old], { id: "w1", slug: "change" }))).toMatchObject({ slug: "change@published", workflowId: "w1" });
    expect(at(old, null)).toMatchObject({ live_id: null });
  });

  test("the live flow is its published graph when the one repository's own copy of it differs, with its variant and its runs", async () => {
    let flow = own("tidy", "Repo tidy");
    const pub = (id: string, slug: string, attrs: string, nodes: any = [{ id: "drive", label: "Team step", type: "agent" }], edges: any = []) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph ${slug} { graph [kind="line", label="Team ${slug}", ${attrs}] }`, nodes, edges, updated_at: 5 });
    const live = { _id: "lf1", workspace: "team:t1", team_id: "t1", flow: { id: "w1", slug: "tidy", label: "Team tidy" }, sources: null, on: true, caps: { hands_per_day: null }, hands_today: 0, load: { working: 0, cap: 1 }, waiting: null, queue: [], running: [], hold: null };
    const see = async (tidy: any) => {
      seed([main("team:t1", UM, [flow])],
        [run("line", { workflow_name: "tidy", workflow_slug: "tidy", workflow_id: "w1", org_role_id: "or1", repository: UM }), run("own", { workflow_name: "tidy", workflow_slug: "tidy", repository: UM })],
        [tidy, pub("w2", "tidy2", 'extends="tidy.cast"')]);
      useInboxStore.setState({ liveFlows: { lf1: live } } as any);
      const l = await library();
      useInboxStore.setState({ liveFlows: {} } as any);
      return { spine: spineOf(l.lib)?.slug, rows: l.lib.lines.filter((e) => e.flow.slug.startsWith("tidy")).map((e) => [e.flow.slug, e.flow.label, e.spine, e.variants.map((v) => v.flow.slug)]), runs: (slug: string) => (l.runsOf.get(slug) ?? []).map((r) => r._id), step: libraryEntry(l.lib, "tidy@published")?.flow.nodes[0].label };
    };
    const differs = await see(pub("w1", "tidy", "takes=branch"));
    expect(differs.spine).toBe("tidy@published");
    expect(differs.rows).toEqual([["tidy@published", "Team tidy", true, ["tidy2"]], ["tidy", "Repo tidy", false, []]]);
    expect(differs.step).toBe("Team step");
    expect([differs.runs("tidy@published"), differs.runs("tidy")]).toEqual([["line"], ["own"]]);
    // The same steps told in other words are another flow; the same graph is one row.
    const words = (prompt: string) => flow.nodes.map((n) => (n.id === "drive" ? { ...n, prompt } : n));
    flow = { ...flow, nodes: words("New words") as any };
    expect((await see(pub("w1", "tidy", "takes=branch", words("Old words"), flow.edges))).spine).toBe("tidy@published");
    const same = await see(pub("w1", "tidy", "takes=branch", flow.nodes, flow.edges));
    expect(same.rows).toEqual([["tidy", "Repo tidy", true, ["tidy2"]]]);
    expect(same.runs("tidy").sort()).toEqual(["line", "own"]);
  });

  test("the live flow's variants and judge route are their published graphs too, with their line's runs", async () => {
    const step = (label: string) => ({ nodes: [{ id: "drive", label, type: "agent" }] as RepoFlow["nodes"], edges: [] });
    const row = (id: string, slug: string, label: string, over: Record<string, unknown> = {}) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph ${slug} { graph [kind="line", label="Team ${slug}"${over.base ? `, extends="${over.base}.cast"` : ""}] }`, updated_at: 5, ...step(label), ...over });
    const rows = [row("w1", "tidy", "Team"), row("w2", "tidy2", "Team 2", { base: "tidy" }), row("w3", "cases", "Team judge", { runs_from: "library", serves: ["judge-review"] }), row("w4", "aside", "Team aside")];
    const line = (id: string, slug: string, repository = UM) => run(id, { workflow_name: slug, workflow_slug: slug, workflow_id: id, org_role_id: "or1", repository });
    const see = async (repos: [string, Record<string, string>][], runs = [line("w2", "tidy2"), line("w3", "cases")]) => {
      seed(repos.map(([r, has]) => main("team:t1", r, Object.entries(has).map(([slug, label]) => own(slug, `Repo ${slug}`, { ...step(label), ...(slug === "tidy2" ? { base: "tidy" } : {}) })))), runs, rows);
      useInboxStore.setState({ liveFlows: { lf1: { _id: "lf1", workspace: "team:t1", team_id: "t1", flow: { id: "w1", slug: "tidy", label: "Team tidy" }, sources: null, on: true, caps: { hands_per_day: null }, hands_today: 0, load: { working: 0, cap: 1 }, waiting: null, queue: [], running: [], hold: null } } } as any);
      const l = await library();
      useInboxStore.setState({ liveFlows: {} } as any);
      return {
        spine: spineOf(l.lib)?.slug,
        rows: Object.fromEntries(l.lib.lines.filter((e) => /^(tidy|cases|aside)/.test(e.flow.slug)).map((e) => [e.flow.slug, e.variants.map((v) => v.flow.slug).sort()])),
        ran: Object.fromEntries([...l.runsOf].flatMap(([slug, rs]) => rs.map((r) => [r._id, slug]))),
      };
    };
    const all = { tidy: "Repo", tidy2: "Repo 2", cases: "Repo judge", aside: "Repo aside" };
    const both = await see([[UM, all]]);
    expect(both.spine).toBe("tidy@published");
    // One outside the live flow's family is listed the same way.
    expect(both.rows).toEqual({ "tidy@published": ["tidy2@published"], tidy: ["tidy2"], "cases@published": [], cases: [], "aside@published": [], aside: [] });
    expect(both.ran).toEqual({ w2: "tidy2@published", w3: "cases@published" });
    // Only the variant's copy differs.
    const variant = await see([[UM, { tidy: "Team", tidy2: "Repo 2" }]]);
    expect(variant.spine).toBe("tidy");
    expect(variant.rows).toEqual({ tidy: ["tidy2", "tidy2@published"], cases: [], aside: [] });
    expect(variant.ran.w2).toBe("tidy2@published");
    // Every copy is the published graph: one row each.
    const same = await see([[UM, { tidy: "Team", tidy2: "Team 2", cases: "Team judge" }]]);
    expect(same.rows).toEqual({ tidy: ["tidy2"], cases: [], aside: [] });
    // One repository's copy is the published graph and another's is not: a line's run in either ran the published one.
    const mixed = await see([[UM, { tidy: "Repo", tidy2: "Repo 2" }], ["union-ai/web", { tidy: "Team", tidy2: "Team 2" }]]);
    expect(mixed.spine).toBe("tidy@published");
    expect(mixed.rows["tidy@published"]).toEqual(["tidy2@published"]);
    expect(mixed.ran.w2).toBe("tidy2@published");
  });

  test("a published flow whose copy in the repository differs can be made live, moved off and moved back", async () => {
    const pub = (id: string, slug: string) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph ${slug} { graph [kind="line", label="Team ${slug}"] }`, nodes: [{ id: "x", label: "Team step", type: "agent" }], edges: [], updated_at: 5 });
    const offers = async (live: string | null) => {
      seed([main("team:t1", UM, [own("tidy", "Repo tidy")])], [], [pub("w1", "tidy"), pub("w2", "other")]);
      useInboxStore.setState({ liveFlows: live ? { lf1: { _id: "lf1", workspace: "team:t1", team_id: "t1", flow: { id: live, slug: live === "w1" ? "tidy" : "other", label: "" }, sources: null, on: true, caps: { hands_per_day: null }, hands_today: 0, load: { working: 0, cap: 1 }, waiting: null, queue: [], running: [], hold: null } } : {} } as any);
      const { lib } = await library();
      useInboxStore.setState({ liveFlows: {} } as any);
      return [spineOf(lib)?.slug ?? null, Object.fromEntries(lib.lines.filter((e) => e.live_id).map((e) => [e.flow.slug, e.live_id]))];
    };
    const both = { "tidy@published": "w1", other: "w2" };
    expect(await offers(null)).toEqual([null, both]);
    expect(await offers("w1")).toEqual(["tidy@published", both]);
    expect(await offers("w2")).toEqual(["other", both]);
  });

  test("a run that records library versions ran the published flow; one that records none ran its repository's", async () => {
    const kept = { _id: "w3", workspace: "team:t1", user_id: "u2", slug: "kept", name: "kept", source: 'digraph kept { graph [kind="line", label="Team kept"] }', nodes: [{ id: "x", label: "Team step", type: "agent" }], edges: [], updated_at: 5 };
    const of = (id: string, over = {}) => run(id, { workflow_name: "kept", workflow_slug: "kept", workflow_id: "w3", repository: UM, ...over });
    seed([main("team:t1", UM, [own("kept", "Repo kept")])], [of("detached", { flow_versions: [{ workflow_id: "w3", version_id: "v1" }] }), of("file", { graph_version_id: "v0" })], [kept]);
    const l = await library();
    expect(["kept@published", "kept"].map((slug) => (l.runsOf.get(slug) ?? []).map((r) => r._id))).toEqual([["detached"], ["file"]]);
  });

  test("a published flow names the published segment it runs while the repository's own differs", async () => {
    const pub = (id: string, slug: string, kind: string, nodes: any[]) => ({ _id: id, workspace: "team:t1", user_id: "u1", slug, name: slug, source: `digraph ${slug} { graph [kind="${kind}", label="Team ${slug}"] land [flow="land"] }`, nodes, edges: [], updated_at: 5 });
    const step = (label: string) => [{ id: "x", label, type: "agent" }];
    const see = async (label: string) => {
      seed([main("team:t1", UM, [own("land", "Repo land", { kind: "segment", nodes: step(label) as any, edges: [] })])], [],
        [pub("w1", "onefix", "line", [{ id: "land", label: "Land", type: "agent", segment_entry: true, segment_flow: "land" }, { id: "land__x", label: "Team", type: "agent", segment: "land" }]), pub("w2", "land", "segment", step("Team"))]);
      const l = await library();
      return [l.flows.find((f) => f.slug === "onefix")?.uses, l.lib.segments.filter((f) => f.slug.startsWith("land")).map((f) => f.slug).sort()];
    };
    expect(await see("Repo")).toEqual([["land@published"], ["land", "land@published"]]);
    expect(await see("Team")).toEqual([["land"], ["land"]]);
  });

  test("a file its repository starts one way is one flow with a push of it, and an edit of it is two", async () => {
    // What the CLI sends for one file: the report cut to the start this repository takes, and the push whole.
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-start-")));
    const file = path.join(dir, ".codecast", "flows", "careful.cast");
    const write = (note: string) => fs.writeFileSync(file, `digraph careful {\n  graph [kind="line", extends="change", label="Careful ship"]\n  direct_check [label="${note}"]\n}\n`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write("Check");
      const row = { _id: "w1", workspace: "team:t1", user_id: "u1", updated_at: 5, ...JSON.parse(JSON.stringify((await filePushBody(file, "mac")).body)) };
      const listed = async (mode: string) => {
        const report = JSON.parse(JSON.stringify(repoFlowsReport(dir, `git@github.com:${UM}.git`, { ship_mode: mode })));
        seed([main("team:t1", UM, report.flows)], [], [row]);
        const l = await library();
        const own = l.flows.find((f) => f.slug === "careful")!;
        return [own.nodes.length < row.nodes.length, l.flows.filter((f) => f.label === "Careful ship").map((f) => f.slug), libraryEntry(l.lib, "careful")?.live_id];
      };
      expect(await listed("pr")).toEqual([false, ["careful"], "w1"]);
      expect(await listed("direct")).toEqual([true, ["careful"], "w1"]);
      write("Check twice");
      expect(await listed("direct")).toEqual([true, ["careful", "careful@published"], null]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a copy a run left behind is listed only for a repository that runs it", async () => {
    const copy = (over = {}) => ({ _id: "w1", workspace: "user:u1", user_id: "u1", slug: "tidy", name: "tidy", source: 'digraph tidy { graph [kind="line", label="Tidy"] }', nodes: [{ id: "x", label: "Old step", type: "agent" }], edges: [], updated_at: 5, ...over });
    const see = async (repos: string[], row: object) => {
      seed([main("user:u1", "me/app", [own("tidy", "Tidy")]), ...repos.map((r) => main("user:u1", r, []))], [], [row]);
      return (await library("user:u1")).flows.filter((f) => (f.runs_as ?? f.slug) === "tidy").map((f) => f.slug);
    };
    expect(await see([], copy())).toEqual(["tidy"]);
    expect(await see(["me/other"], copy())).toEqual(["tidy", "tidy@published"]);
    // One the person saved to the library is what their library runs run.
    expect(await see([], copy({ runs_from: "library" }))).toEqual(["tidy", "tidy@published"]);
  });

  test("the published flow is a default only where a repository runs it", async () => {
    const pub = { _id: "w1", workspace: "team:t1", user_id: "u1", slug: "tidy", name: "tidy", source: 'digraph tidy { graph [kind="line", label="Team tidy"] }', nodes: [{ id: "x", label: "Team step", type: "agent" }], edges: [], updated_at: 5 };
    const see = async (repos: string[]) => {
      seed([main("team:t1", UM, [own("tidy", "Repo tidy")]), ...repos.map((r) => main("team:t1", r, []))], [], [pub]);
      const { flows } = await library();
      expect(flows.some((f) => f.slug === "tidy@published")).toBe(true);
      return [...defaultSlugsOf(flows, "tidy", false)].sort();
    };
    expect(await see([])).toEqual(["tidy"]);
    expect(await see(["union-ai/site"])).toEqual(["tidy", "tidy@published"]);
  });

  test("a repository's segments stay its own when another repository adds one of the same name", () => {
    const change = own("change", "B", { nodes: [{ id: "work", label: "Work", type: "agent", segment_flow: "drive" }] as RepoFlow["nodes"], edges: [] });
    const b = { repository: "b/app", flows: [change, own("drive", "B drive", { kind: "segment" })] };
    const segment = (a: RepoFlow[]) => workspaceRepoFlows([{ repository: "a/app", flows: a }, b]).find((f) => f.slug === "change@b/app")?.nodes[0].segment_flow;
    const a = own("change", "A");
    expect(segment([a])).toBe("drive");
    expect(segment([a, own("drive", "A drive", { kind: "segment" })])).toBe("drive@b/app");
  });

  test("a repository's variant sits under the flow it extends", async () => {
    const base = SHIPPED_FLOWS.find((f) => f.kind === "line" && f.slug !== "change" && f.slug !== "personal")!.slug;
    seed([main("team:t1", UM, [own("um-fix", "Our fix", { base })])]);
    expect((await library()).lib.lines.find((e) => e.flow.slug === base)?.variants.map((v) => v.flow.label)).toEqual(["Our fix"]);
  });

  test("a personal workspace keeps the personal Ship for its other repositories", async () => {
    seed([main("user:u1", "me/app", [own("change", "Mine")]), main("user:u1", "me/other", [])]);
    const l = await library("user:u1");
    expect(l.flows.filter((f) => f.slug.startsWith("change") || f.slug === "personal").map((f) => [f.slug, f.where]).sort()).toEqual([["change", "repo"], ["personal", "shipped"]]);
  });
});
