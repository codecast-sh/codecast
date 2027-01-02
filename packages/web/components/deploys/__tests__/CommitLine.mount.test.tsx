// The Deploys page's two views of every change, mounted on the real store: each change once with its person, session, steps and time,
// read down toward live, and what is in one behind a press. Only Convex is faked.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/deploys" });
const w = dom.window;
const restore = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, Event: w.Event, MutationObserver: w.MutationObserver,
  getComputedStyle: w.getComputedStyle.bind(w), requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number, cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
});
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined }));
const noThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
mock.module("next/link", () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { CommitLine } = await import("../CommitLine");
const { TrackView } = await import("../TrackView");
const { TargetChips } = await import("../TargetChips");
afterAll(() => { closeDomWindow(dom); restore(); });

const MIN = 60_000, NOW = Date.now(), TEAM = "team1", sha = (c: string) => c.repeat(40);
const deploy = (id: string, at: number, over: object = {}) => ({ _id: `_${id}`, workspace: `team:${TEAM}`, target: "web", repository: "o/r", short_id: id, status: "live", action: "deploy", rollback_of: null, sha: sha("a"), previous_sha: null, version: null, url: null, started_by: null, note: null, commits: 0, sessions: [], commit_rows: [], created_at: at, live_at: at + 4 * MIN, finished_at: null, ...over });
const target = { _id: "web", workspace: `team:${TEAM}`, team_id: TEAM, name: "web", repository: "o/r", runs: "here", policy: "release", paths: [], queue: { known: true, truncated: false, commits: 1, shown: 1, untouched: 0, head_sha: null, head_ci: "passed", head_ci_url: null, groups: [{ key: "none", session: null, ci: "passed", commits: [{ sha: sha("b"), subject: "Waits here", at: NOW, main_at: NOW, author: "Ana Ruiz", session: { conversation_id: "c1", short_id: "c1", title: "Ana's session", user_id: "u1" }, tasks: [], ci: "passed", ci_url: null, insertions: 12, deletions: 3 }] }] } };
const run = (id: string, over: object) => ({ _id: id, status: "running", task_id: null, task_short_id: null, task_title: id, workflow_slug: "change", workflow_label: null, current_node_id: "direct_review", current_node_label: "CI and review", node_statuses: [{ node_id: "direct_review", status: "running", started_at: NOW - MIN }], pr: null, fail_reason: null, gate_prompt: null, gate_decision_short_id: null, gate_decision_status: null, spawner_conversation_id: "c1", primary_conversation_id: null, project_path: "/r", user_id: "u1", created_at: NOW - 10 * MIN, updated_at: NOW, track: "direct", ...over });
const pulse = { at: NOW, runs: ["Early", "Landing", "Broken"].map((run_id) => ({ run_id, session: { conversation_id: "c1", last_active_at: NOW, running: true, ...(run_id === "Early" ? { note: { text: "Two findings left", at: NOW } } : {}) }, machine: { name: "m", online: true, last_seen: NOW } })) };
const runs = [
  run("Landing", { current_node_id: "land__ship", current_node_label: "Land", node_statuses: [{ node_id: "land__ship", status: "running", started_at: NOW - MIN }] }),
  run("Early", {}),
  run("Broken", { current_node_id: "checks_fix", current_node_label: "Fix findings", check_verdict: { green: false, at: NOW }, node_statuses: [{ node_id: "checks_fix", status: "running", started_at: NOW - MIN }] }),
  run("Old", { status: "failed", fail_reason: "CI red", updated_at: NOW - 48 * 60 * MIN }),
];
const shippers = [1, 2, 3, 4, 5, 6, 7].map((i) => ({ run_id: `s${i}`, task_short_id: null, merged_sha: null, spawner_conversation_id: null, user_id: null, stand_in: false, created_at: NOW - i * 1000 * MIN, merged_at: NOW - i * 1000 * MIN + 60 * MIN, landing_at: NOW - i * 1000 * MIN + 52 * MIN }));

function mount(props: object = {}, View: any = CommitLine) {
  useInboxStore.setState({ currentUser: { _id: "u2" }, clientState: { ui: { active_team_id: TEAM } }, teamMembers: [{ _id: "u1", name: "Ana Ruiz", roster_team: TEAM }] } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const deploys = [...[1, 2, 3, 4, 5, 6].map((i) => deploy(`dp-${i}`, NOW - i * 1000 * MIN)), deploy("dp-9", NOW - 30 * MIN, { commit_rows: [{ sha: sha("c"), subject: "Went out", author: "Ben Oak" }] })];
  act(() => root.render(<MemoryRouter><View targets={[target] as any} deploys={deploys as any} productions={[]} shipping={{ runs, shippers } as any} pulse={pulse as any} checkouts={[{ path: "/r", repository: "o/r", branch: "main", upstream: null } as any]} me="u2" now={NOW} {...props} /></MemoryRouter>));
  return { host, group: (g: string) => host.querySelector(`[data-commit-group="${g}"]`)!, unmount: () => act(() => root.unmount()) };
}
const click = (el: Element | null) => act(() => (el as HTMLElement).click());

test("each change once, read down toward live, with its person, steps, words and time", () => {
  const { host, group, unmount } = mount();
  expect(host.querySelector("[data-commit-glance]")!.textContent).toMatch(/^3 On the wayfirst live in .+1 Next deploylive about .+Live/);
  const rows = [...group("way").querySelectorAll("[data-commit-run]")];
  expect(rows.map((r) => r.getAttribute("data-commit-run")).at(-1)).toBe("Landing");
  expect(rows).toHaveLength(3);
  const by = (id: string) => host.querySelector(`[data-commit-run="${id}"]`)!;
  expect(by("Early").querySelector("[data-commit-who]")!.textContent).toContain("Ana");
  expect(by("Early").querySelector(".cln-says")!.textContent).toBe("Two findings left");
  expect(by("Early").querySelector(".cln-when")!.textContent).toBe("55m");
  expect(by("Landing").querySelector(".cln-when")!.textContent).toMatch(/^~/);
  expect(by("Broken").querySelector(".cln-words")!.textContent).toBe("CI failed, back with its session");
  expect(by("Broken").querySelector('[data-state="failed"]')!.textContent).toBe("Check");
  expect([...by("Early").querySelectorAll(".dpp-step")].at(-1)!.textContent).toBe("Live");
  const next = group("next").querySelector("[data-commit-row]")!;
  expect(next.textContent).toContain("Waits here");
  expect(next.textContent).toContain("+12");
  expect(next.querySelector(".cln-words")!.textContent).toBe("Waiting for the next deploy");
  expect(group("live").querySelector("[data-commit-row]")!.textContent).toContain("Ben");
  unmount();
});

test("stopped changes fold; a row opens what is in it; nothing in the list acts on a change", () => {
  const { host, group, unmount } = mount();
  expect(host.querySelector('[data-commit-run="Old"]')).toBeNull();
  click(host.querySelector("[data-commit-stopped]"));
  expect(host.querySelector('[data-commit-run="Old"]')).not.toBeNull();
  const early = host.querySelector('[data-commit-run="Early"]')!;
  click(early.querySelector("[data-commit-open]"));
  expect(early.querySelector("[data-commit-forecast]")!.textContent).toContain("On main in");
  expect(early.querySelector("[data-change-next]")!.textContent).toContain("Joins the merge line");
  click(group("next").querySelector("[data-commit-open]"));
  expect(group("next").textContent).toContain("Reading the commit");
  expect(host.querySelector("[data-deploy-go], [data-deploy-rollback], [data-deploy-pause]")).toBeNull();
  unmount();
});

test("a pause says so in place of a time, and nothing read yet is never called nothing", () => {
  const paused = mount({ productions: [{ _id: "o/r", workspace: `team:${TEAM}`, repository: "o/r", pause: { by: "Ana", reason: "rollback" } }] });
  expect(paused.group("next").querySelector("h3")!.textContent).toContain("Paused by Ana");
  expect(paused.group("next").querySelector(".cln-when")!.textContent).toBe("");
  paused.unmount();
  const cold = mount({ shipping: null });
  expect(cold.group("way").textContent).toContain("Reading what is shipping");
  cold.unmount();
});

test.each([[{ known: false }, "What waits for backend can't be read"], [{ reading: true }, "Reading what waits for backend…"]] as const)("a target whose queue is not read is named, and nothing claims to be live everywhere (%o)", (state, says) => {
  const empty = { ...target.queue, commits: 0, shown: 0, groups: [] };
  const { host, group, unmount } = mount({ targets: [{ ...target, queue: empty }, { ...target, _id: "backend", name: "backend", queue: { ...empty, ...state } }] });
  expect(group("next").querySelector("[data-commit-unread]")!.textContent).toContain(says);
  expect(host.textContent).not.toContain("Everything on main is live");
  expect(group("next").querySelector("[data-commit-count]")!.textContent).toBe("–");
  expect(host.querySelector("[data-commit-glance]")!.textContent).toContain("– Next deploy");
  const row = group("live").querySelector("[data-commit-row]")!;
  expect(row.getAttribute("data-tone")).toBe("idle");
  expect(row.querySelector(".cln-words")!.textContent).toBe("Live on web, not known for backend");
  unmount();
});

test("everything read and nothing waiting says so; a failed read of the Ship runs is said beside the kept rows", () => {
  const { host, unmount } = mount({ targets: [{ ...target, queue: { ...target.queue, commits: 0, shown: 0, groups: [] } }], shippingError: true });
  expect(host.textContent).toContain("Everything on main is live");
  expect(host.querySelectorAll('[data-commit-group="way"] [data-commit-run]')).toHaveLength(3);
  expect(host.textContent).toContain("Ship runs can't be read right now");
  unmount();
});

test("the track stands each change at its station once, opens it beside the rail, and acts on nothing", () => {
  const picked: string[] = [];
  const pr = { repository: "o/r", number: 7, title: "Open pull", state: "open", created_at: NOW - MIN, updated_at: NOW - MIN };
  const { host, unmount } = mount({ prs: [pr], onTarget: (x: any) => picked.push(x.name) }, TrackView);
  const stage = (s: string) => host.querySelector(`[data-stage="${s}"]`)!;
  expect(host.querySelectorAll('[data-track-run="Early"], [data-track-run="Landing"], [data-track-run="Broken"]')).toHaveLength(3);
  expect(stage("land").querySelector('[data-track-run="Landing"]')).not.toBeNull();
  expect(stage("fix").querySelector('[data-track-run="Broken"]')).not.toBeNull();
  expect(stage("unsent").querySelector("[data-track-pile]")).not.toBeNull();
  expect(stage("live").textContent).toContain("1 not live yet");
  expect(host.querySelector('[data-track-run="Old"]')).toBeNull();

  click(host.querySelector('[data-track-filter="moving"]'));
  expect(host.querySelector('[data-track-run="Landing"]')!.hasAttribute("data-dim")).toBe(false);
  click(host.querySelector('[data-track-run="Early"]'));
  const panel = host.querySelector("[data-track-panel]")!;
  expect(panel.textContent).toContain("Two findings left");
  expect(panel.querySelector("[data-commit-forecast]")!.textContent).toContain("On main in");
  act(() => { panel.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(host.querySelector("[data-track-panel]")).toBeNull();

  click(host.querySelector('[data-track-target="web"]'));
  expect(picked).toEqual(["web"]);
  expect(host.querySelector("[data-deploy-go], [data-deploy-rollback], [data-deploy-pause]")).toBeNull();
  unmount();
});

test("the track counts nothing before the shipping list is read", () => {
  const { host, unmount } = mount({ shipping: null, prs: null, onTarget: () => {} }, TrackView);
  expect(host.querySelector(".trk-sum")!.textContent).toBe("–stuck");
  unmount();
});

test("the track names a target it could not read, and never calls everything live over it", () => {
  const empty = { ...target.queue, commits: 0, shown: 0, groups: [] };
  const targets = (state: object) => [{ ...target, queue: empty }, { ...target, _id: "backend", name: "backend", queue: { ...empty, ...state } }];
  const blind = mount({ targets: targets({ known: false }), prs: [], onTarget: () => {} }, TrackView);
  expect(blind.host.querySelector('[data-track-unread="backend"]')).not.toBeNull();
  expect(blind.host.querySelector(".trk-main")!.textContent).toBe("main");
  blind.unmount();
  const read = mount({ targets: targets({}), prs: [], onTarget: () => {} }, TrackView);
  expect(read.host.querySelector(".trk-main")!.textContent).toBe("mainall live");
  read.unmount();
});

test("the far end of a long merge line folds in both views; the next to land stay, and a press shows all", () => {
  const waiting = Array.from({ length: 30 }, (_, i) => run(`L${i + 1}`, { current_node_id: "land__merge", current_node_label: "Merge", node_statuses: [{ node_id: "land__merge", status: "running", started_at: NOW - MIN }], lease_place: { holds: false, since: NOW - MIN, position: i + 1 }, spawner_conversation_id: `s${i}` }));
  for (const [View, attr, more, first] of [[CommitLine, "data-commit-run", "[data-commit-line-more]", 10], [TrackView, "data-track-run", '[data-stage="land"] .trk-more', 8]] as const) {
    const { host, unmount } = mount({ shipping: { runs: [run("Early", {}), ...waiting], shippers }, pulse: null, prs: [], onTarget: () => {} }, View);
    const shown = () => [...host.querySelectorAll(`[${attr}^="L"]`)].map((r) => Number(r.getAttribute(attr)!.slice(1))).sort((a, b) => a - b);
    expect(shown()).toEqual(Array.from({ length: first }, (_, i) => i + 1));
    expect(host.querySelector(`[${attr}="Early"]`)).not.toBeNull();
    expect(host.querySelector(more)!.textContent).toContain(String(30 - first));
    click(host.querySelector(more));
    expect(shown()).toHaveLength(30);
    unmount();
  }
});

test("the track says what it could not read: no count without the runs, no empty Not sent without the pull requests, no hidden session", () => {
  const blind = mount({ shipping: null, shippingError: true, prs: null, prsFailed: true, onTarget: () => {} }, TrackView);
  expect(blind.host.querySelector(".trk-sum")!.textContent).toBe("–stuck");
  expect(blind.host.querySelector("[data-track-prs-failed]")).not.toBeNull();
  blind.unmount();
  const hidden = { at: NOW, runs: [{ run_id: "Early", session: { conversation_id: null, last_active_at: NOW, running: true }, machine: { name: "m", online: true, last_seen: NOW } }] };
  const { host, unmount } = mount({ shipping: { runs: [run("Early", { spawner_conversation_id: null })], shippers }, pulse: hidden, prs: [], onTarget: () => {} }, TrackView);
  click(host.querySelector('[data-track-run="Early"]'));
  expect(host.querySelector("[data-track-panel]")!.textContent).toContain("Private session");
  unmount();
});

// Union's shape: a target named for its environment, and two that only the team's own machinery reads.
const shownAs = [
  { ...target, name: "web", label: "backend", about: "The API and workers" },
  { ...target, _id: "flows", name: "line-flows", internal: true, queue: { ...target.queue, commits: 0, shown: 0, groups: [] } },
  { ...target, _id: "targets", name: "deploy-targets", internal: true, queue: { ...target.queue, commits: 0, shown: 0, groups: [] } },
];

test("Track names a target as people see it, and its plumbing stands as one until opened", () => {
  const { host, unmount } = mount({ targets: shownAs, prs: [] }, TrackView);
  const end = host.querySelector('[data-track-target="web"]')!;
  expect(end.querySelector("b")!.textContent).toBe("backend");
  expect(end.textContent).toContain("The API and workers");
  expect(host.querySelectorAll("[data-track-target]")).toHaveLength(1);
  const fold = host.querySelector("[data-track-internal]")!;
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  click(fold);
  expect([...host.querySelectorAll("[data-track-target]")].map((x) => x.getAttribute("data-track-target"))).toEqual(["web", "line-flows", "deploy-targets"]);
  unmount();
});

test("the fold says which of its targets failed without being opened", () => {
  const failed = { ...shownAs[2], _id: "targets" };
  const { host, unmount } = mount({ targets: [shownAs[0], failed, shownAs[1]], deploys: [deploy("dp-20", NOW - MIN, { target: "deploy-targets", status: "failed", live_at: null })], prs: [] }, TrackView);
  expect(host.querySelector("[data-track-internal] [data-tone=failed]")!.textContent).toBe("deploy-targets: last deploy failed");
  unmount();
});

test("a failed one speaks for the fold before one going out", () => {
  const deploys = [deploy("dp-20", NOW - MIN, { target: "line-flows", status: "running", live_at: null }), deploy("dp-21", NOW - 2 * MIN, { target: "deploy-targets", status: "failed", live_at: null })];
  const { host, unmount } = mount({ targets: shownAs, deploys, prs: [] }, TrackView);
  expect(host.querySelector("[data-track-internal] em")!.textContent).toBe("deploy-targets: last deploy failed");
  unmount();
  const chips = mount({ targets: shownAs, deploys, proofs: new Map(), picked: null, onFocus: new Set(), named: false, onTarget: () => {} }, TargetChips);
  expect(chips.host.querySelector("[data-deploy-internal]")!.getAttribute("data-tone")).toBe("failed");
  chips.unmount();
});

test("the list's words and steps use the shown name", () => {
  const { group, unmount } = mount({ targets: shownAs, deploys: [deploy("dp-9", NOW - 30 * MIN, { commit_rows: [{ sha: sha("c"), subject: "Went out", author: "Ben Oak" }] })] });
  expect(group("live").querySelector(".cln-words")!.textContent).not.toContain("web");
  expect(group("next").querySelector(".dpp-step")!.textContent).toBe("backend");
  unmount();
});

test("the chips fold plumbing into one, which opens for a target on screen", () => {
  const { host, unmount } = mount({ targets: shownAs, proofs: new Map(), picked: null, onFocus: new Set(), named: false, onTarget: () => {} }, TargetChips);
  const names = () => [...host.querySelectorAll("[data-deploy-target]")].map((x) => x.querySelector(".dpp-target-name")!.textContent);
  expect(names()).toEqual(["backend"]);
  expect(host.querySelector("[data-deploy-target]")!.getAttribute("title")).toContain("The API and workers");
  click(host.querySelector("[data-deploy-internal]"));
  expect(names()).toEqual(["backend", "line-flows", "deploy-targets"]);
  unmount();
  const on = mount({ targets: shownAs, proofs: new Map(), picked: "flows", onFocus: new Set(), named: false, onTarget: () => {} }, TargetChips);
  expect(on.host.querySelector('[data-deploy-target="line-flows"]')!.getAttribute("aria-current")).toBe("true");
  on.unmount();
});
