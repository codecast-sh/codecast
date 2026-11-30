// /priorities' workspace chips (components/priorities/PrioritiesToolbar):
// showing just one workspace is one press, and showing them all again is one
// more (ct-103939). Before this, the chips only toggled themselves, so with
// three workspaces a person pressed twice to see one and twice to undo it.
// Proves: an "only this workspace" control reachable from a chip (found by
// `data-workspace-only="<key>"`, or a button/menu item naming the workspace
// with "only", on the chip or behind its context menu) leaves exactly that
// workspace shown, from all-shown and from X hidden; from there one press
// (a "Show all" control in the toolbar, or the same control again) restores
// every workspace and keeps the sort and the other filters; and a plain chip
// press still toggles just its own workspace.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritiesToolbar.only.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { useLocation } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { mount, order, row, step, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

useInboxStore.getState().syncTable("teams", [
  { _id: TEAM_ID, name: "Degrade Co", role: "admin", features: { priorities: true } },
  { _id: "team-aardvark", name: "Aardvark", role: "member", icon: "rocket", features: { priorities: true } },
  { _id: "team-gamma", name: "Gamma", role: "member", features: { priorities: true } },
] as any);
const TEAM = `team:${TEAM_ID}`;
const AARD = "team:team-aardvark";
const GAMMA = "team:team-gamma";
const ALL = [TEAM, AARD, GAMMA];

const ROWS = [
  row(1, "Ship the redesign", 1, [step("s1", "Land it", "critical")], { last_active_at: 10 }),
  row(2, "Union launch", 1, [step("s1", "Pick a date", "critical")], { workspace: AARD, last_active_at: 20 }),
  row(3, "Gamma kickoff", 1, [step("s1", "Pick a lead", "critical")], { workspace: GAMMA, last_active_at: 30 }),
];
const OF: Record<string, string> = { [TEAM]: "pri-1", [AARD]: "pri-2", [GAMMA]: "pri-3" };

let location = "";
function Probe() {
  const l = useLocation();
  location = l.pathname + l.search;
  return null;
}
const page = (path = "/priorities") => mount(<><Probe />{view({ rows: ROWS })}</>, path);
const setPref = (v: Record<string, unknown> | undefined) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, priorities_view: v } } }));
afterEach(() => setPref(undefined));
const params = () => Object.fromEntries(new URLSearchParams(location.split("?")[1] ?? ""));
const hiddenParam = () => (params().hide ?? "").split(",").filter(Boolean).sort();
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); });
const chip = (c: Element, key: string) => c.querySelector(`[data-workspace-chip="${key}"]`) as HTMLElement;
const shown = (c: Element) => ALL.filter((k) => chip(c, k)?.getAttribute("aria-pressed") === "true");
const label = (el: Element) => `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`;
const NAME: Record<string, string> = { [TEAM]: "Degrade Co", [AARD]: "Aardvark", [GAMMA]: "Gamma" };

function findOnly(key: string): HTMLElement | null {
  const tagged = document.querySelector(`[data-workspace-only="${key}"]`);
  if (tagged) return tagged as HTMLElement;
  const cands = [...document.querySelectorAll("button, [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox]")];
  return (cands.find((b) => /\bonly\b/i.test(label(b)) && label(b).includes(NAME[key]!)) as HTMLElement) ?? null;
}
/** The "only this workspace" control for `key`: on the chip, or behind its context menu. */
async function onlyControl(c: Element, key: string): Promise<HTMLElement> {
  let el = findOnly(key);
  if (!el) {
    await act(async () => { chip(c, key).dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    el = findOnly(key);
  }
  if (!el) throw new Error(`no "only ${NAME[key]}" control reachable from its workspace chip: the chips only toggle themselves`);
  return el;
}
/** One press back to every workspace: a toolbar "Show all", else the solo chip's own control again. */
async function showAll(c: Element, solo: string): Promise<HTMLElement> {
  const toolbar = c.querySelector("[data-priorities-toolbar]")!;
  const tagged = toolbar.querySelector("[data-workspace-show-all]");
  if (tagged) return tagged as HTMLElement;
  const named = [...toolbar.querySelectorAll("button")].find((b) => /show all/i.test(label(b)) && !b.hasAttribute("data-clear-filters"));
  if (named) return named as HTMLElement;
  return onlyControl(c, solo);
}

test("a plain chip press still toggles just its own workspace", async () => {
  const p = await page();
  const c = p.container;
  try {
    expect(shown(c)).toEqual(ALL);
    expect(chip(c, AARD).title).toBe("Hide Aardvark");
    await press(chip(c, AARD));
    expect(shown(c)).toEqual([TEAM, GAMMA]);
    expect(chip(c, AARD).title).toBe("Show Aardvark");
    expect(hiddenParam()).toEqual([AARD]);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("one press shows only one workspace, and one more shows them all again, keeping the sort and filters", async () => {
  const p = await page(`/priorities?sort=recent&person=${VIEWER_ID}`);
  const c = p.container;
  try {
    expect(shown(c)).toEqual(ALL);
    await press(await onlyControl(c, AARD));
    expect(shown(c)).toEqual([AARD]);
    expect(order(c)).toEqual([OF[AARD]]);
    expect(hiddenParam()).toEqual([TEAM, GAMMA].sort());
    expect(params()).toMatchObject({ sort: "recent", person: VIEWER_ID });

    await press(await showAll(c, AARD));
    expect(shown(c)).toEqual(ALL);
    expect(hiddenParam()).toEqual([]);
    expect(params()).toMatchObject({ sort: "recent", person: VIEWER_ID });
    expect(order(c)).toHaveLength(3);
  } finally {
    await p.unmount();
  }
}, 60_000);

test("only X when X was hidden shows X and hides the rest", async () => {
  const p = await page(`/priorities?hide=${encodeURIComponent(GAMMA)}`);
  const c = p.container;
  try {
    expect(shown(c)).toEqual([TEAM, AARD]);
    await press(await onlyControl(c, GAMMA));
    expect(shown(c)).toEqual([GAMMA]);
    expect(order(c)).toEqual([OF[GAMMA]]);
    expect(hiddenParam()).toEqual([TEAM, AARD].sort());
  } finally {
    await p.unmount();
  }
}, 60_000);
