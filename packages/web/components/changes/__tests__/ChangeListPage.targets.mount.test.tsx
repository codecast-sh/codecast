// Where the code runs, and the track, on /changes (docs/architecture/changes.md CH13): the strip's tiles, what a picked
// one dims, the same changes by stage, and the address that names both.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/ChangeListPage.targets.mount.test.tsx
import { expect, test } from "bun:test";
import { changeListPage, DAY, landed, MIN, NOW, row, run } from "../../../test-helpers/changeListPage";

const { answers, open, close, address, $, $$, press, inGroup, waitFor } = await changeListPage();

const target = (name: string) => ({ _id: `t-${name}`, name, repository: "acme/app", policy: "auto", queue: { known: true, groups: [], commits: 0, shown: 0 } });
const reach = (...targets: Array<[string, string]>) => ({ state: "going_out", sha: null, targets: targets.map(([t, state]) => ({ target: t, state, deploy: null })) });
/** One in check, one going live to web with cli already out, one shipped. */
function seed() {
  const [checking, going] = [row(1, { title: "Say why a run stopped", branch: "say-why" }), landed(2, NOW - 5 * MIN, { title: "Keep drafts" })];
  answers["codeChanges:list"] = [checking, going, landed(3, NOW - DAY, { title: "Shipped one" })];
  answers["workflow_runs:shippingRuns"] = { runs: [run(1, { change_id: checking._id, change_short_id: "chg-1" })], shippers: [] };
  answers["deployTargets:view"] = { targets: [target("web"), target("cli"), target("backend")] };
  answers["codeChanges:standing"] = [{ change_id: going._id, reach: reach(["web", "waiting"], ["cli", "live"]), reach_read: "read", deploys: true }];
}
const tiles = () => $$("[data-change-target]").map((x) => x.dataset.changeTarget);
const pick = (name: string) => press($(`[data-change-target="${name}"] .tgs-pick`)!);
const away = () => $$("[data-away]").map((r) => r.dataset.changeRow ?? r.dataset.changeCard);
const view = (name: string) => press($$("button, [role=tab]").find((b) => b.textContent === name)!);

test("a tile a target in a fixed order, and picking one dims what does not go there until it is let go", async () => {
  seed();
  await open();
  await waitFor(() => inGroup("deploy").length > 0);
  expect(tiles()).toEqual(["backend", "cli", "web"]);
  expect($('[data-change-target="web"] [data-change-target-open]')!.getAttribute("href")).toBe("/deploys?target=web");
  expect(away()).toEqual([]);
  await pick("web");
  expect(address()).toBe("/changes?target=web");
  expect($('[data-change-target="web"] .tgs-pick')!.getAttribute("aria-pressed")).toBe("true");
  expect(away()).toContain("chg-1");
  expect(away()).not.toContain("chg-2");
  await pick("backend");
  expect(away()).toContain("chg-2");
  await pick("backend");
  expect([away().length, address()]).toEqual([0, "/changes"]);
});

test("the track holds the same open changes by stage, its target picks with it, and the view is there next time", async () => {
  seed();
  await open("/changes?target=cli");
  await waitFor(() => inGroup("deploy").length > 0);
  await view("Track");
  const column = (id: string) => $$(`[data-change-column="${id}"] [data-change-card]`).map((c) => c.dataset.changeCard);
  expect($$("[data-change-column]").map((c) => c.dataset.changeColumn)).toEqual(["check", "land", "deploy"]);
  expect([column("check"), column("land"), column("deploy")]).toEqual([["chg-1"], [], ["chg-2"]]);
  expect(away()).toEqual(["chg-1"]);
  expect(tiles()).toEqual(["backend", "cli", "web"]);
  expect(new URLSearchParams(address().split("?")[1]).get("view")).toBe("track");
  // Nothing in it acts on a change or a target.
  expect($$("[data-change-track] button").filter((b) => !b.matches(".tgs-pick, .chl-more")).map((b) => b.outerHTML.slice(0, 80))).toEqual([]);
  await close();
  await open();
  await waitFor(() => !!$("[data-change-track]"));
  await view("List");
  expect($("[data-change-track]")).toBeNull();
  expect(address()).toBe("/changes");
});

test("a workspace that deploys nothing has no strip", async () => {
  answers["codeChanges:list"] = [row(1)];
  await open();
  expect($("[data-change-targets]")).toBeNull();
});

test("with no change at all, or none readable, the targets are still there to open", async () => {
  const opens = () => $$("[data-change-target-open]").map((a) => a.getAttribute("href"));
  const says = (words: string) => waitFor(() => document.body.textContent!.includes(words));
  answers["deployTargets:view"] = { targets: [target("web")] };
  for (const [changes, at, words] of [[[], "/changes", "No changes yet"], [[], "/changes?view=track", "No changes yet"], [new Error("down"), "/changes", "Changes can't be read right now"]] as const) {
    answers["codeChanges:list"] = changes;
    await open(at);
    await says(words);
    expect([at, opens()]).toEqual([at, ["/deploys?target=web"]]);
    await close();
  }
  // Still being read.
  answers["codeChanges:list"] = undefined;
  await open();
  expect([!!$("[data-change-cold]"), opens()]).toEqual([true, ["/deploys?target=web"]]);
});
