import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";
import { LabelChipsRow } from "../LabelChipsRow";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-103907: a person looking to group sessions by priority opened the +N
// pill three times (it read +483, +485, +484 between opens), picked two
// workspaces and Top 3, and only then found Priorities in the separate view
// picker. Three things must hold for that detour to go away:
//   1. the pill's count does not move when a popover row is picked;
//   2. Priorities sits above Folders and Machines in the popover;
//   3. the Priorities section offers grouping the inbox by priority.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const A = "mh73xedd7ep2nmr082mqnxts2x86kzfy";
const B = "jx75sqw53801qvexsvem39mbhh88c8wt";
const TOP_N: Array<[string, number]> = [["pr:3", 2], ["pr:5", 3], ["pr:10", 5]];
const WORKSPACES: Array<[string, number]> = [["ws:team:t1", 7], ["ws:team:t2", 4], ["ws:user:u1", 3]];
const MACHINES: Array<[string, number]> = Array.from({ length: 5 }, (_, i) => [`mc:m${i}`, 5 - i]);
const FOLDERS: Array<[string, number]> = Array.from({ length: 20 }, (_, i) => [`folder${i}`, 20 - i]);

beforeEach(() => {
  useInboxStore.setState({
    buckets: {
      [A]: { _id: A, name: "growth", sort_order: 0 },
      [B]: { _id: B, name: "outreach", sort_order: 1 },
    } as any,
    activeBucketFilter: null,
    activeProjectFilter: null,
    chipFilterExclude: false,
    extraBucketFilters: [],
    extraProjectFilters: [],
    activeProjectPath: null,
    // Union has Priorities on, so the personal workspace offers the grouping.
    teams: [{ _id: "t1", name: "Union", features: { priorities: true } }, { _id: "t2", name: "Acme" }],
    currentUser: { _id: "u1" },
    machineRoster: MACHINES.map(([k]) => ({ device_id: k.slice(3), label: `box-${k.slice(3)}` })),
  } as any);
  useInboxStore.getState().setInboxViewMode("grouped");
});

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <MemoryRouter>
        <LabelChipsRow
          bucketCounts={{}}
          projectCounts={FOLDERS}
          projectPathByName={{}}
          machineCounts={MACHINES}
          priorityCounts={TOP_N}
          workspaceCounts={WORKSPACES}
          dropSessionOnLabel={() => {}}
        />
      </MemoryRouter>,
    ),
  );
  const pill = () =>
    [...container.querySelectorAll("button")].find((b) => /^\+\d+$/.test((b.textContent || "").trim())) as HTMLElement;
  const done = async () => {
    await act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
  };
  return { container, pill, done };
}

const popoverEl = () =>
  [...document.body.querySelectorAll("div")].find((d) => (d.getAttribute("class") || "").includes("z-[9999]")) as
    | HTMLElement
    | undefined;

async function openPopover(pill: HTMLElement) {
  pill.getBoundingClientRect = () =>
    ({ left: 900, right: 940, top: 80, bottom: 100, width: 40, height: 20, x: 900, y: 80, toJSON() {} }) as DOMRect;
  if (!popoverEl()) await act(() => pill.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  return popoverEl()!;
}

test("the +N count stays the same when a workspace or Top 3 is picked and cleared", async () => {
  const { pill, done } = await mount();
  try {
    const before = pill().textContent!.trim();
    for (const key of ["ws:team:t1", "pr:3"]) {
      await act(() => useInboxStore.setState({ activeProjectFilter: key } as any));
      expect({ picked: key, pill: pill().textContent!.trim() }).toEqual({ picked: key, pill: before });
      await act(() => useInboxStore.setState({ activeProjectFilter: null } as any));
      expect(pill().textContent!.trim()).toBe(before);
    }
  } finally {
    await done();
  }
});

test("Priorities sits above Folders and Machines in the +N popover", async () => {
  const { pill, done } = await mount();
  try {
    const text = (await openPopover(pill())).textContent ?? "";
    const at = (s: string) => text.indexOf(s);
    expect(at("Priorities")).toBeGreaterThanOrEqual(0);
    expect(at("Folders")).toBeGreaterThanOrEqual(0);
    expect(at("Machines")).toBeGreaterThanOrEqual(0);
    expect(at("Priorities")).toBeLessThan(at("Folders"));
    expect(at("Priorities")).toBeLessThan(at("Machines"));
  } finally {
    await done();
  }
});

test("the +N popover offers one click that groups the inbox by priority", async () => {
  const { pill, done } = await mount();
  try {
    const pop = await openPopover(pill());
    const entry = [...pop.querySelectorAll<HTMLElement>("button, [role=menuitem], [role=menuitemradio]")].find((el) =>
      /group\b.*\bpriorit/i.test(el.textContent || ""),
    );
    expect(entry).toBeTruthy();
    await act(() => entry!.click());
    expect(useInboxStore.getState().inboxViewMode()).toBe("priorities");
  } finally {
    await done();
  }
});
