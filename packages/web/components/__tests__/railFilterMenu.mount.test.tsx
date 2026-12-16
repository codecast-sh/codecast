import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { FolderActivity } from "../../lib/railFolderFilter";
// Imported before the DOM globals exist, so the store skips its browser-only
// cache hydration (IndexedDB), which JSDOM can't serve.
import { chipBucketFilters, chipProjectFilters, useInboxStore } from "../../store/inboxStore";
import { RailFilterMenu } from "../RailFilterMenu";
import { countFilterMatches } from "../../store/filterPreview";
import { isMac } from "../../shortcuts";
import { MemoryRouter } from "react-router";

// The session rail's filter is one button and one menu (components/RailFilterMenu).
// What matters: the idle header shows no chip row, the menu's folder list is a
// short one (five, no scratch folders) with the rest behind "All folders…",
// an active filter names every term on the button with a way to clear it, and
// while ⇧ is held each count previews what its ⇧-click leaves.

// A real URL: setting a filter writes it to the address bar (pushState).
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/inbox" });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w,
  document: w.document,
  navigator: w.navigator,
  HTMLElement: w.HTMLElement,
  HTMLButtonElement: w.HTMLButtonElement,
  HTMLInputElement: w.HTMLInputElement,
  Element: w.Element,
  Node: w.Node,
  Event: w.Event,
  CustomEvent: w.CustomEvent,
  MouseEvent: w.MouseEvent,
  PointerEvent: w.PointerEvent ?? w.MouseEvent,
  KeyboardEvent: w.KeyboardEvent,
  FocusEvent: w.FocusEvent,
  MutationObserver: w.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  DOMRect: w.DOMRect,
  requestAnimationFrame: w.requestAnimationFrame,
  cancelAnimationFrame: w.cancelAnimationFrame,
  getComputedStyle: w.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const A = "mh73xedd7ep2nmr082mqnxts2x86kzfy";
const B = "jx75sqw53801qvexsvem39mbhh88c8wt";

const projectCounts: Array<[string, number]> = [
  ["a8c23c5c-46dd-4f1e-9a2b-3c4d5e6f7a8b", 50],
  ["littlebird", 40],
  ["alexandergreen", 15],
  ["codecast", 12],
  ["infra", 9],
  ["docs-site", 6],
  ["website", 4],
  ["and-just-in-general-this-is", 1],
];
const now = Date.now();
const projectActivity: Record<string, FolderActivity> = Object.fromEntries(
  projectCounts.map(([name, count]) => [name, { recent: count, lastActive: now }]),
);
const projectPathByName = Object.fromEntries(projectCounts.map(([name]) => [name, `/code/${name}`]));

beforeEach(() => {
  useInboxStore.setState({
    buckets: {
      [A]: { _id: A, name: "growth", sort_order: 0 },
      [B]: { _id: B, name: "outreach", sort_order: 1 },
    } as any,
    activeBucketFilter: null,
    activeProjectFilter: null,
    bucketFilterExclude: false, projectFilterExclude: false,
    extraBucketFilters: [],
    extraProjectFilters: [],
    activeProjectPath: null,
  } as any);
});

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

// The cards the counts count: sessions in three folders, one labelled growth;
// four on machine m2 in team t1's workspace, two in u1's own.
const row = (id: string, folder: string, team: boolean) => ({
  _id: id.padEnd(32, "0"), session_id: id, title: id, project_path: `/code/${folder}`, status: "active", started_at: now, updated_at: now, user_id: "u1",
  ...(team ? { owner_device_id: "m2", team_id: "t1", team_visibility: "full" } : {}),
});
const countRows = [row("c1", "codecast", true), row("c2", "codecast", true), row("c3", "codecast", true), row("i1", "infra", true), row("i2", "infra", false), row("l1", "littlebird", false)] as any[];
const NO_NESTING = new Map();
const bucketByConv: Record<string, string> = { [countRows[0]._id]: A, [countRows[3]._id]: A };

type Extra = Partial<Pick<Parameters<typeof RailFilterMenu>[0], "showTeam" | "teamScope" | "onTeamScope" | "oldCount" | "showOld" | "onShowOld">>;
async function mount(priorityCounts: Array<[string, number]> = [], machineCounts: Array<[string, number]> = [], workspaceCounts: Array<[string, number]> = [], extra: Extra = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <MemoryRouter>
        <RailFilterMenu
          bucketCounts={{ [A]: 3 }}
          projectCounts={projectCounts}
          projectPathByName={projectPathByName}
          machineCounts={machineCounts}
          priorityCounts={priorityCounts}
          workspaceCounts={workspaceCounts}
          projectActivity={projectActivity}
          dropSessionOnLabel={() => {}}
          cardsFor={(state) => countFilterMatches(countRows, state, bucketByConv, NO_NESTING)}
          showTeam={extra.showTeam ?? false}
          teamScope={extra.teamScope ?? false}
          onTeamScope={extra.onTeamScope ?? (() => {})}
          oldCount={extra.oldCount ?? 0}
          showOld={extra.showOld ?? false}
          onShowOld={extra.onShowOld ?? (() => {})}
        />
      </MemoryRouter>,
    ),
  );
  cleanup = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  const button = () => container.querySelector<HTMLButtonElement>("[data-sv-filter-button]")!;
  const open = () =>
    act(async () => {
      button().dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  const folders = () => [...document.querySelectorAll<HTMLElement>("[data-filter-folder]")].map((el) => el.dataset.filterFolder);
  return { container, button, open, folders };
}

test("the idle header is one Filter button, no chip row", async () => {
  const m = await mount();
  expect(m.button().textContent).toBe("Filter");
  expect(m.button().hasAttribute("data-active")).toBe(false);
  expect(m.container.querySelectorAll("button").length).toBe(1);
  expect(m.container.textContent).not.toContain("littlebird");
  expect(m.container.querySelector("[data-sv-rail-filter-clear]")).toBeNull();
});

test("the short list caps at five and leaves out UUID and one-off prompt folders", async () => {
  const m = await mount();
  await m.open();
  expect(m.folders()).toEqual(["littlebird", "alexandergreen", "codecast", "infra", "docs-site"]);
  // Labels share the menu, with New label… kept.
  expect(document.querySelector(`[data-filter-label="${A}"]`)).toBeTruthy();
  expect(document.querySelector("[data-filter-new-label]")).toBeTruthy();
});

test("All folders… shows every folder, scratch ones included, and searches them", async () => {
  const m = await mount();
  await m.open();
  const all = document.querySelector<HTMLElement>("[data-filter-all-folders]")!;
  expect(all.textContent).toContain(String(projectCounts.length));
  await act(async () => all.click());
  expect(m.folders()).toEqual(projectCounts.map(([name]) => name));
  const search = document.querySelector<HTMLInputElement>("[data-filter-folder-search]")!;
  expect(search).toBeTruthy();
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!;
    setValue.call(search, "site");
    search.dispatchEvent(new w.Event("input", { bubbles: true }));
  });
  expect(m.folders()).toEqual(["docs-site", "website"]);
});

test("picking a folder filters to it, and the button names it with a clear ×", async () => {
  const m = await mount();
  await m.open();
  const item = document.querySelector<HTMLElement>('[data-filter-folder="codecast"]')!;
  await act(async () => item.click());
  const st = useInboxStore.getState();
  expect(st.activeProjectFilter).toBe("codecast");
  expect(st.activeProjectPath).toBe("/code/codecast");
  expect(m.button().textContent).toBe("codecast");
  expect(m.button().getAttribute("data-active")).toBe("true");
  const clear = m.container.querySelector<HTMLButtonElement>("[data-sv-rail-filter-clear]")!;
  expect(clear).toBeTruthy();
  await act(async () => clear.click());
  expect(useInboxStore.getState().activeProjectFilter).toBeNull();
  expect(m.button().textContent).toBe("Filter");
});

test("a filter that hides sessions says how many on its ×, and the press brings them back", async () => {
  useInboxStore.setState({ activeProjectFilter: "codecast", activeProjectPath: "/code/codecast" } as any);
  const m = await mount();
  const clear = m.container.querySelector<HTMLButtonElement>("[data-sv-rail-filter-clear]")!;
  // Three of the six cards are outside codecast: clearing adds exactly those.
  expect(clear.querySelector("[data-sv-rail-filter-hidden]")?.textContent).toBe("3 hidden");
  expect(clear.getAttribute("aria-label")).toBe("Clear filter, 3 hidden");
  await act(async () => clear.click());
  expect(useInboxStore.getState().activeProjectFilter).toBeNull();
  expect(m.container.querySelector("[data-sv-rail-filter-hidden]")).toBeNull();
});

test("a filter that hides nothing draws no count, only its ×", async () => {
  useInboxStore.setState({ activeProjectFilter: "website", activeProjectPath: "/code/website", projectFilterExclude: true } as any);
  const m = await mount();
  const clear = m.container.querySelector<HTMLButtonElement>("[data-sv-rail-filter-clear]")!;
  expect(clear).toBeTruthy();
  expect(clear.querySelector("[data-sv-rail-filter-hidden]")).toBeNull();
  expect(clear.getAttribute("aria-label")).toBe("Clear filter");
});

test("an exclusion and a multi-term label filter read on the button", async () => {
  useInboxStore.setState({ activeProjectFilter: "littlebird", activeProjectPath: "/code/littlebird", projectFilterExclude: true } as any);
  const m = await mount();
  expect(m.button().textContent).toBe("Not littlebird");
  await act(async () => {
    useInboxStore.setState({
      activeProjectFilter: null,
      activeProjectPath: null,
      bucketFilterExclude: false, projectFilterExclude: false,
      activeBucketFilter: A,
      extraBucketFilters: [{ id: B, exclude: false }],
    } as any);
  });
  expect(m.button().textContent).toBe("growth, outreach");
  expect(m.button().getAttribute("aria-label")).toBe("Filter: growth, outreach");
});

test("an active folder outside the top five still shows in the short list, marked", async () => {
  useInboxStore.setState({ activeProjectFilter: "website", activeProjectPath: "/code/website" } as any);
  const m = await mount();
  await m.open();
  expect(m.folders()).toContain("website");
  expect(document.querySelector<HTMLElement>('[data-filter-folder="website"]')!.dataset.term).toBe("include");
});

test("⇧-click adds a term and keeps the menu open; ⌥+Enter on the keyboard hides", async () => {
  const m = await mount();
  await m.open();
  await act(async () => {
    document.querySelector<HTMLElement>('[data-filter-folder="codecast"]')!.click();
  });
  await m.open();
  await act(async () => {
    document
      .querySelector<HTMLElement>('[data-filter-folder="infra"]')!
      .dispatchEvent(new w.MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  expect(document.querySelector('[data-filter-folder="infra"]')).toBeTruthy(); // still open
  const st = useInboxStore.getState();
  expect(st.activeProjectFilter).toBe("codecast");
  expect(st.extraProjectFilters.map((t: { id: string }) => t.id)).toEqual(["infra"]);
  expect(m.button().textContent).toBe("codecast, infra");

  // A plain keyboard pick with ⌥ held: "everything but this folder".
  await act(async () => {
    document
      .querySelector<HTMLElement>('[data-filter-folder="littlebird"]')!
      .dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true }));
  });
  expect(useInboxStore.getState().activeProjectFilter).toBe("littlebird");
  expect(useInboxStore.getState().projectFilterExclude).toBe(true);
  expect(m.button().textContent).toBe("Not littlebird");
});

test("the menu reads Projects, Folders, Machines, Priorities, then Labels", async () => {
  useInboxStore.setState({ machineRoster: [{ device_id: "m2", label: "jb-m2-pro" }] } as any);
  const m = await mount([["pr:3", 2], ["pr:5", 3], ["pr:10", 5]], [["mc:m2", 4]]);
  try {
    await m.open();
    const menu = document.querySelector<HTMLElement>("[data-sv-rail-filter-menu]")!;
    const headings = [...menu.querySelectorAll<HTMLElement>("[role=group], [data-radix-collection-item], div")]
      .map((el) => el.textContent?.trim())
      .filter((t): t is string => ["Folders", "Machines", "Priorities", "Labels"].includes(t ?? ""));
    expect([...new Set(headings)]).toEqual(["Folders", "Machines", "Priorities", "Labels"]);
    expect(m.folders().filter((f) => f?.startsWith("pr:"))).toEqual(["pr:3", "pr:5", "pr:10"]);
    expect(document.querySelector('[data-filter-folder="pr:5"]')?.textContent).toContain("Top 5");
    // No count on a Top N row: what its filter keeps differs by view.
    expect(document.querySelector('[data-filter-folder="pr:5"]')?.textContent?.trim()).toBe("Top 5");
    // A total is the cards a plain click leaves: the four rows on m2.
    expect(document.querySelector('[data-filter-folder="mc:m2"] [data-filter-count]')?.textContent).toBe("4");
  } finally {
    useInboxStore.setState({ machineRoster: [] } as any);
  }
});

test("sessions across workspaces: a Workspaces section first, named by team, and picking one filters to it", async () => {
  useInboxStore.setState({ teams: [{ _id: "t1", name: "Union" }], currentUser: { _id: "u1" } } as any);
  const m = await mount([], [], [["ws:team:t1", 7], ["ws:user:u1", 3]]);
  try {
    await m.open();
    const menu = document.querySelector<HTMLElement>("[data-sv-rail-filter-menu]")!;
    const headings = [...menu.querySelectorAll<HTMLElement>("div")]
      .map((el) => el.textContent?.trim())
      .filter((t): t is string => ["Workspaces", "Folders", "Labels"].includes(t ?? ""));
    expect([...new Set(headings)]).toEqual(["Workspaces", "Folders", "Labels"]);
    expect(document.querySelector('[data-filter-folder="ws:team:t1"]')?.textContent).toContain("Union");
    expect(document.querySelector('[data-filter-folder="ws:team:t1"] [data-filter-count]')?.textContent).toBe("4");
    expect(document.querySelector('[data-filter-folder="ws:user:u1"] [data-filter-count]')?.textContent).toBe("2");
    expect(document.querySelector('[data-filter-folder="ws:user:u1"]')?.textContent).toContain("Personal");
    await act(async () => {
      document.querySelector<HTMLElement>('[data-filter-folder="ws:team:t1"]')!.click();
    });
    expect(useInboxStore.getState().activeProjectFilter).toBe("ws:team:t1");
    expect(m.button().textContent).toBe("Union");
  } finally {
    useInboxStore.setState({ teams: [], currentUser: null } as any);
  }
});

test("one workspace: no Workspaces section", async () => {
  const m = await mount();
  await m.open();
  expect(document.querySelector("[data-sv-rail-filter-menu]")?.textContent).not.toContain("Workspaces");
});

test("no session in the top 10: no Priorities section", async () => {
  const m = await mount([]);
  await m.open();
  expect(document.querySelector("[data-sv-rail-filter-menu]")?.textContent).not.toContain("Priorities");
});

test("picking Top 3 filters to it and the button reads Top 3", async () => {
  const m = await mount([["pr:3", 2], ["pr:5", 3], ["pr:10", 5]]);
  await m.open();
  await act(async () => {
    document.querySelector<HTMLElement>('[data-filter-folder="pr:3"]')!.click();
  });
  expect(useInboxStore.getState().activeProjectFilter).toBe("pr:3");
  expect(m.button().textContent).toContain("Top 3");
});

test("a Top N in the filter keeps its section when nothing ranks there now", async () => {
  useInboxStore.setState({ activeProjectFilter: "pr:3" } as any);
  const m = await mount([]);
  await m.open();
  expect(document.querySelector('[data-filter-folder="pr:3"]')?.getAttribute("data-term")).toBe("include");
});

test("terms of every kind read comma-separated; a lone label wears its colour, anything else the filter icon", async () => {
  useInboxStore.setState({ activeBucketFilter: A } as any);
  const m = await mount([["pr:3", 2]]);
  expect(m.button().textContent).toBe("growth");
  expect(m.button().querySelector("[data-filter-face-label]")).toBeTruthy();
  await act(async () => {
    useInboxStore.getState().setChipFilter(
      [{ id: A, exclude: false }],
      [{ id: "codecast", path: "/code/codecast", exclude: true }, { id: "pr:3", path: null, exclude: false }],
    );
  });
  expect(m.button().textContent).toBe("Not codecast, Top 3, growth");
  expect(m.button().querySelector("[data-filter-face-label]")).toBeNull();
  expect(m.button().querySelector("svg")).toBeTruthy();
  // The × clears every term on both axes.
  await act(async () => m.container.querySelector<HTMLButtonElement>("[data-sv-rail-filter-clear]")!.click());
  expect(m.button().textContent).toBe("Filter");
  expect(useInboxStore.getState().activeBucketFilter).toBeNull();
  expect(useInboxStore.getState().activeProjectFilter).toBeNull();
});

test("Show leads the menu with Team's sessions and Old sessions, each a toggle that keeps the menu open", async () => {
  const picks: string[] = [];
  const m = await mount([], [], [], { showTeam: true, oldCount: 12, onTeamScope: (on) => picks.push(`team:${on}`), onShowOld: (on) => picks.push(`old:${on}`) });
  await m.open();
  const menu = document.querySelector<HTMLElement>("[data-sv-rail-filter-menu]")!;
  const headings = [...menu.querySelectorAll<HTMLElement>("div")]
    .map((el) => el.textContent?.trim())
    .filter((t): t is string => ["Show", "Folders", "Labels"].includes(t ?? ""));
  expect([...new Set(headings)]).toEqual(["Show", "Folders", "Labels"]);
  expect(document.querySelector('[data-filter-show="old"]')?.textContent).toContain("12");
  await act(async () => document.querySelector<HTMLElement>('[data-filter-show="team"]')!.click());
  await act(async () => document.querySelector<HTMLElement>('[data-filter-show="old"]')!.click());
  expect(picks).toEqual(["team:true", "old:true"]);
  expect(document.querySelector('[data-filter-show="team"]')).toBeTruthy(); // still open
});

test("no old sessions and no team: no Show section", async () => {
  const m = await mount();
  await m.open();
  expect(document.querySelector("[data-filter-show]")).toBeNull();
});

test("every row wears its kind's icon in one column, and the hint line names ⇧ and ⌥", async () => {
  useInboxStore.setState({ teams: [{ _id: "t1", name: "Union" }], currentUser: { _id: "u1" }, machineRoster: [{ device_id: "m2", label: "jb-m2-pro" }] } as any);
  try {
    const m = await mount([["pr:3", 2]], [["mc:m2", 4]], [["ws:team:t1", 7], ["ws:user:u1", 3]]);
    await m.open();
    for (const key of ["ws:team:t1", "ws:user:u1", "codecast", "mc:m2", "pr:3"]) {
      expect(document.querySelectorAll(`[data-filter-folder="${key}"] [data-filter-kind-icon]`).length).toBe(1);
    }
    const keys = document.querySelector<HTMLElement>("[data-filter-keys]")!;
    expect(keys.textContent).toContain("combine");
    expect(keys.textContent).toContain("exclude");
    expect([...keys.querySelectorAll("kbd")].map((k) => k.textContent)).toEqual(["⇧", isMac ? "⌥" : "Alt"]);
  } finally {
    useInboxStore.setState({ teams: [], currentUser: null, machineRoster: [] } as any);
  }
});

test("holding ⇧ turns each count into its ⇧-click's result, and the list after the click holds that many", async () => {
  const m = await mount([["pr:3", 0]]);
  await m.open();
  const count = (key: string) => document.querySelector<HTMLElement>(`[data-filter-folder="${key}"] [data-filter-preview]`)?.textContent ?? null;
  expect(count("codecast")).toBeNull();
  // The total: the cards a plain click on codecast leaves.
  expect(document.querySelector('[data-filter-folder="codecast"] [data-filter-count]')?.textContent).toBe("3");
  await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Shift", shiftKey: true })); });
  expect(count("codecast")).toBe("3");
  expect(count("infra")).toBe("2");
  // A Top N row previews too, though it shows no total.
  expect(count("pr:3")).toBe("0");
  expect(document.querySelector(`[data-filter-label="${A}"] [data-filter-preview]`)?.textContent).toBe("2");
  expect(document.querySelector('[data-filter-keys-shift="held"] kbd')?.className).toContain("text-sol-cyan");
  // ⇧-click codecast: the list then holds the 3 it previewed, and infra now previews codecast + infra.
  await act(async () => {
    document.querySelector<HTMLElement>('[data-filter-folder="codecast"]')!.dispatchEvent(new w.MouseEvent("click", { bubbles: true, shiftKey: true }));
  });
  expect(countFilterMatches(countRows, useInboxStore.getState(), bucketByConv, NO_NESTING)).toBe(3);
  expect(count("infra")).toBe("5");
  // A checked row previews its removal.
  expect(count("codecast")).toBe("6");
  // Labels AND with the folders: growth within codecast.
  expect(document.querySelector(`[data-filter-label="${A}"] [data-filter-preview]`)?.textContent).toBe("1");
  await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keyup", { key: "Shift", shiftKey: false })); });
  expect(count("infra")).toBeNull();
  expect(document.querySelector('[data-filter-keys-shift="held"]')).toBeNull();
});

test("a term whose label is gone reads Deleted label on the button and in the menu, and any click there removes just it", async () => {
  useInboxStore.setState({ activeBucketFilter: "bkgone", bucketFilterExclude: false, extraBucketFilters: [] } as any);
  const m = await mount();
  expect(m.button().textContent).toBe("Deleted label");
  // No colour hashed from the words "Deleted label": the filter icon.
  expect(m.button().querySelector("[data-filter-face-label]")).toBeNull();
  // With other terms on, a plain click takes out the dead term and leaves the rest.
  await act(async () => useInboxStore.getState().setChipFilter([{ id: "bkgone", exclude: false }, { id: A, exclude: false }], [{ id: "codecast", path: "/code/codecast", exclude: false }]));
  await m.open();
  const row = document.querySelector<HTMLElement>('[data-filter-label="bkgone"]')!;
  expect(row.textContent).toContain("Deleted label");
  expect(row.getAttribute("data-term")).toBe("include");
  expect(row.hasAttribute("title")).toBe(false);
  await act(async () => row.click());
  const st = useInboxStore.getState();
  expect(chipBucketFilters(st).map((t) => t.id)).toEqual([A]);
  expect(chipProjectFilters(st).map((t) => t.id)).toEqual(["codecast"]);
  expect(m.button().textContent).toBe("codecast, growth");
});

test("Team's sessions and Old sessions on read in the face like terms, and × turns them off with the terms", async () => {
  const picks: string[] = [];
  useInboxStore.setState({ activeBucketFilter: A, bucketFilterExclude: false, extraBucketFilters: [] } as any);
  const m = await mount([], [], [], { showTeam: true, teamScope: true, oldCount: 12, showOld: true, onTeamScope: (on) => picks.push(`team:${on}`), onShowOld: (on) => picks.push(`old:${on}`) });
  expect(m.button().textContent).toBe("Team's sessions, Old sessions, growth");
  expect(m.button().getAttribute("data-active")).toBe("true");
  // Not a lone label any more: the filter icon.
  expect(m.button().querySelector("[data-filter-face-label]")).toBeNull();
  await act(async () => m.container.querySelector<HTMLButtonElement>("[data-sv-rail-filter-clear]")!.click());
  expect(picks).toEqual(["team:false", "old:false"]);
  expect(useInboxStore.getState().activeBucketFilter).toBeNull();
});

test("Team's sessions alone still reads on the face, with its ×; Old sessions with none past the fold does not", async () => {
  const m = await mount([], [], [], { showTeam: true, teamScope: true, oldCount: 0, showOld: true });
  expect(m.button().textContent).toBe("Team's sessions");
  expect(m.container.querySelector("[data-sv-rail-filter-clear]")).toBeTruthy();
});
