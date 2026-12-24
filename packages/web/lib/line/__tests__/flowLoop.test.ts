import { describe, expect, test } from "bun:test";
import { flowLoop, runsAtChecks, runsNamed, runsOfLane, runsOfPeople } from "../flowLoop";

const NOW = Date.parse("2026-11-06T12:00:00Z");
const flow = (slug: string, takes: string[], stations: Array<{ id: string; kind: string }>) => ({ slug, label: slug[0].toUpperCase() + slug.slice(1), takes, stations }) as any;
const library = [
  { ...flow("change", ["branch", "task"], [{ id: "check", kind: "segment" }]), uses: ["check", "review", "judge", "decide", "ship", "deploy"] },
  flow("judge", ["branch"], [{ id: "judge", kind: "call" }]),
  flow("onefix", ["task"], [{ id: "build", kind: "agent" }, { id: "triage", kind: "agent" }, { id: "decide", kind: "person" }]),
  flow("check", ["branch"], [{ id: "verify", kind: "script" }]),
  flow("review", ["branch"], [{ id: "review", kind: "agent" }]),
  flow("decide", ["branch"], [{ id: "decide", kind: "person" }]),
];
const map = {
  lanes: [{ key: "onefix", steps: [{ id: "build", running: 3, stalled: 1, waiting: 0 }, { id: "decide", running: 0, stalled: 0, waiting: 2 }] }],
  sources: [{ key: "a", label: "Errors", today: 5, state: "flowing", route: "onefix" }, { key: "b", label: "Judge", today: 0, state: "stopped", route: "unfiled" }],
  liveFlow: { queued: 13038 }, header: { problemsOpen: 40, watching: 3, regressed: 1, decisionsForYou: 2, decisionsForTeam: 5 },
  shipped: [{ reopenedBy: { source: "a" } }, { reopenedBy: null }],
} as any;
const run = (id: string, slug: string, status: string, node: string) => ({ _id: id, status, workflow_slug: slug, current_node_id: node });

describe("the whole loop", () => {
  const loop = flowLoop({
    map, library, now: NOW, queued: 4,
    owned: [{ merge: true, projects: [{}, {}] }, { merge: false, projects: [{}] }] as any,
    runs: [run("1", "change", "running", "review__review"), run("2", "change", "paused", "decide__decide"), run("3", "change", "running", "ship__rebase"), run("4", "onefix", "running", "build"), run("5", "change", "completed", "deploy")],
    deploys: [{ status: "live", live_at: NOW - 1000, created_at: NOW - 2000 }, { status: "failed", created_at: NOW - 1000 }, { status: "running", created_at: NOW - 500 }, { status: "cancelled", created_at: NOW - 3 * 86_400_000 }, { status: "requested", created_at: NOW - 400 }, { status: "live", live_at: NOW - 3 * 86_400_000, created_at: NOW - 3 * 86_400_000 }],
  });

  test("the rules: sources, owners, prompts in the live flows, checks and person gates, how many roles merge on their own", () => {
    // Sources read as the strip reads them (signalCounts): every source feeds; one that files nothing is not filed, not silent.
    expect(loop.rules).toEqual({ sources: { feeds: 2, silent: 0, unfiled: 1 }, owners: { roles: 2, projects: 3 }, skills: { prompts: 2 }, gates: { checks: 3, people: 1 }, autonomy: { merging: 1, roles: 2 } });
  });

  test("the two ways in: a person's change on a flow that takes a branch, the line on its lanes", () => {
    expect(loop.person).toEqual({ running: 2, waiting: 1 });
    expect(loop.line).toEqual({ running: 3, waiting: 2, stalled: 1 });
    expect(loop.problems).toEqual({ open: 40, queued: 4 });
  });

  test("the shared checks count the runs standing in them; a person's gate is marked", () => {
    // In the order the Change flow runs them, a new judge with them; landing and deploying are not checks.
    expect(loop.checks.map((c) => [c.slug, c.person, c.at, c.waiting])).toEqual([["check", false, 0, 0], ["review", false, 1, 0], ["judge", false, 0, 0], ["decide", true, 1, 1]]);
  });

  test("the runs at a check are the ones the Checks count counts, from any flow", () => {
    const runs = [run("1", "change", "running", "review__review"), run("2", "change", "paused", "decide__decide"), run("3", "change", "running", "ship__rebase"), run("6", "change", "completed", "review__review")];
    expect(runsAtChecks(runs, library).map((r) => r._id)).toEqual(["1", "2"]);
    expect(runsAtChecks(runs, library).length).toBe(loop.checks.reduce((n, c) => n + c.at, 0));
  });

  test("ship and watch, and what comes back", () => {
    expect(loop.ship).toEqual({ landing: 1, going: 1, liveToday: 1, failedToday: 1, watching: 3 });
    expect(loop.back).toEqual({ regressed: 1, reopened: 1 });
    expect(loop.decisions).toEqual({ you: 2, team: 5 });
  });
});

describe("a repository whose own change takes the plain name", () => {
  const own = { ...flow("change", ["task"], [{ id: "drive", kind: "agent" }]), uses: ["drive"], repository: "acme/app" };
  const stock = { ...library[0], slug: "change@codecast", runs_as: "change", runs_in: ["acme/site"], uses: ["check@codecast", "judge", "ship", "deploy"] };
  const mixed = [own, stock, { ...library[3], slug: "check@codecast", runs_as: "check" }, ...library.filter((f) => !["change", "check"].includes(f.slug))] as any;
  const of = (id: string, repository: string, node: string) => ({ ...run(id, "change", "running", node), repository });

  test("a run counts by the flow its own repository runs", () => {
    expect(runsOfPeople([of("app", "acme/app", "drive"), of("site", "acme/site", "check__verify")], mixed, null).map((r) => r._id)).toEqual(["site"]);
  });

  test("a check is named and opened as the library's, never a repository's copy", () => {
    const ours = { ...flow("check", ["branch"], [{ id: "x", kind: "person" }]), label: "App's check", repository: "acme/app" };
    const checks = flowLoop({ map: null, library: [ours, ...mixed] as any, runs: [], owned: [], deploys: [], queued: 0, now: NOW }).checks;
    expect(checks.find((c) => c.slug === "check")).toMatchObject({ label: "Check", page: "check@codecast", person: false });
  });

  test("the stock flow's checks are still counted, at the station the run names", () => {
    expect(runsAtChecks([of("site", "acme/site", "check__verify"), of("j", "acme/site", "judge__judge")], mixed).map((r) => r._id)).toEqual(["site", "j"]);
  });
});

test("a lane holds every run of its flow's name, whichever repository's copy it ran", () => {
  const a = { _id: "a" }, b = { _id: "b" }, c = { _id: "c" }, d = { _id: "d" };
  const byFlow = new Map([["tidy", [a]], ["tidy@published", [b]], ["tidy@acme/none", [c]], ["tidier", [d]]]);
  expect(runsNamed(byFlow, "tidy")).toEqual([a, b, c]);
  expect(runsOfLane("tidy", [], byFlow, [a, b, c, d])).toEqual([a, b, c]);
  expect(runsOfLane("tidy@published", [], byFlow, [a, b, c, d])).toEqual([b]);
});

describe("the run list narrowed to a flow", () => {
  const a = { _id: "a" }, b = { _id: "b" }, c = { _id: "c" };
  const byFlow = new Map([["onefix", [a, b]], ["judge", [c]]]);
  test("a flow lists its own runs, live and none the family's, off every other flow's", () => {
    expect(runsOfLane("judge", [a, b], byFlow, [a, b, c])).toEqual([c]);
    expect(runsOfLane("live", [a, b], byFlow, [a, b, c])).toEqual([a, b]);
    expect(runsOfLane(null, [a, b], byFlow, [a, b, c])).toEqual([a, b]);
    expect(runsOfLane("off", [a, b], byFlow, [a, b, c])).toEqual([c]);
    expect(runsOfLane("gone", [a, b], byFlow, [a, b, c])).toEqual([]);
  });
});
