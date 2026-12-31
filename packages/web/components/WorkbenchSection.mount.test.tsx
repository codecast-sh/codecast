// Mounts the rail's Layouts section on the real store and does what a person
// does: double-click a layout to rename it, and duplicate one from its hover
// actions, landing in the copy's name box with the copy just below the original.
// Run: bun test --timeout 120000 components/WorkbenchSection.mount.test.tsx
import assert from "node:assert/strict";
import { test, beforeAll, afterAll, mock } from "bun:test";
import { replaceGlobals } from "../test-helpers/globals";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let WorkbenchSection: typeof import("./WorkbenchSection").WorkbenchSection;
let useInboxStore: typeof import("../store/inboxStore").useInboxStore;
let prefs: unknown;
let restoreGlobals: () => void;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
  restoreGlobals = replaceGlobals({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    Event: dom.window.Event, MouseEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const realNav = { ...(await import("next/navigation")) };
  mock.module("next/navigation", () => ({ ...realNav, useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/inbox" }));
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ WorkbenchSection } = await import("./WorkbenchSection"));
  ({ useInboxStore } = await import("../store/inboxStore"));
  const { captureWorkbench } = await import("../store/workbench");
  // A real arrangement, then one panel moved so no row matches the live chrome.
  const snap = captureWorkbench(useInboxStore.getState().workspace as any, { path: "/inbox" });
  prefs = { ...snap, zen: !snap.zen };
}, 120_000);

afterAll(() => restoreGlobals());

const row = (id: string, name: string, created_at: number, extra: Record<string, unknown> = {}) => ({
  _id: id, client_key: `ck_${id}`, name, page: "workspace", prefs, is_mine: true, created_at, updated_at: created_at, ...extra,
});

function seed() {
  useInboxStore.setState((s: any) => ({
    savedViews: {
      a: row("a", "All", 1),
      b: row("b", "Union", 2),
      c: row("c", "Theirs", 3, { is_mine: false, shared: true, owner_name: "Ashot" }),
    },
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: undefined, layout_order: undefined } },
  }) as any);
}

const names = () => [...document.querySelectorAll<HTMLElement>("[data-layout-row]")].map((r) => r.querySelector("span.truncate")?.textContent ?? r.querySelector("input")?.value);
const rowEl = (id: string) => document.querySelector<HTMLElement>(`[data-layout-row="${id}"]`)!;
const input = () => document.querySelector<HTMLInputElement>('[data-rail-group="layouts"] input');

async function typeInto(el: HTMLInputElement, value: string) {
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
const key = (el: HTMLElement, k: string) => React.act(async () => { el.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true })); });
const dblclick = (el: HTMLElement) => React.act(async () => { el.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })); });
const click = (el: HTMLElement) => React.act(async () => { el.click(); });

test("team sessions changes offer Update and restore with the layout", async () => {
  const { captureWorkbench, captureViews } = await import("../store/workbench");
  const s = useInboxStore.getState();
  const snap = captureWorkbench(s.workspace as any, {
    path: "/inbox", zen: s.clientState.ui?.zen_mode ?? false,
    views: captureViews({ inbox_scope: "mine" }),
  });
  useInboxStore.setState({
    savedViews: { scope: row("scope", "Scope check", 1, { prefs: snap }) },
    activeWorkbenchId: "scope",
    clientState: { ui: { inbox_scope: "mine" } },
  } as any);
  const root = createRoot(document.getElementById("root")!);
  const update = () => rowEl("scope").querySelector<HTMLButtonElement>('button[title="Update to the current layout"]')!;
  const alwaysShown = () => update().parentElement === rowEl("scope");
  try {
    await React.act(async () => root.render(<WorkbenchSection isNarrow={false} />));
    assert.equal(alwaysShown(), false);
    await React.act(async () => useInboxStore.getState().updateClientUI({ inbox_scope: "team" }));
    assert.equal(alwaysShown(), true, "changing only team scope must offer Update without hover");
    await click(update());
    assert.equal((useInboxStore.getState().savedViews.scope.prefs as any).views.inbox_scope, "team");
    assert.equal(alwaysShown(), false, "updating clears the change indicator");
    await React.act(async () => useInboxStore.getState().updateClientUI({ inbox_scope: "mine" }));
    assert.equal(alwaysShown(), true);
    await click(rowEl("scope").querySelector("button")!);
    assert.equal(useInboxStore.getState().clientState.ui?.inbox_scope, "team");
    assert.equal(alwaysShown(), false);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("double-click renames, a duplicate opens named and lands below its original", async () => {
  seed();
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () => root.render(<WorkbenchSection isNarrow={false} />));
    assert.deepEqual(names(), ["All", "Union", "Theirs"]);

    // Rename: double-click opens the name selected; Enter saves it.
    await dblclick(rowEl("b").querySelector("button")!);
    let box = input()!;
    assert.equal(box.value, "Union");
    assert.equal(document.activeElement, box, "the name box takes focus");
    assert.equal(box.selectionStart, 0);
    assert.equal(box.selectionEnd, "Union".length, "the old name is selected, ready to type over");
    await typeInto(box, "Union work");
    await key(box, "Enter");
    assert.equal(input(), null);
    assert.equal((useInboxStore.getState().savedViews as any).b.name, "Union work");

    // Escape leaves the name alone.
    await dblclick(rowEl("a").querySelector("button")!);
    await typeInto(input()!, "nope");
    await key(input()!, "Escape");
    assert.equal((useInboxStore.getState().savedViews as any).a.name, "All");

    // Focus the app moves by itself (a switch opening a conversation focuses its
    // composer) keeps the box open; a press elsewhere ends the edit and saves.
    await dblclick(rowEl("a").querySelector("button")!);
    await typeInto(input()!, "All of it");
    const composer = document.body.appendChild(document.createElement("textarea"));
    await React.act(async () => { composer.focus(); await new Promise((r) => setTimeout(r, 50)); });
    assert.equal(document.activeElement, input(), "the box takes its focus back");
    await React.act(async () => {
      composer.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true }));
      composer.focus();
    });
    assert.equal(input(), null);
    assert.equal((useInboxStore.getState().savedViews as any).a.name, "All of it");

    // A shortcut that opens something else (⌘K's palette) ends the edit too.
    await dblclick(rowEl("a").querySelector("button")!);
    await typeInto(input()!, "All again");
    await React.act(async () => {
      input()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
      composer.focus();
    });
    assert.equal(input(), null);
    assert.equal((useInboxStore.getState().savedViews as any).a.name, "All again");
    composer.remove();
    await React.act(async () => useInboxStore.getState().updateSavedView("a", { name: "All" }));

    // A teammate's shared layout is not yours to rename.
    await dblclick(rowEl("c").querySelector("button")!);
    assert.equal(input(), null);

    // Duplicate: the copy's name box opens under the original, name selected.
    await click(rowEl("a").querySelector<HTMLElement>('button[aria-label="Duplicate"]')!);
    box = input()!;
    assert.equal(box.value, "All copy");
    assert.equal(document.activeElement, box);
    assert.equal(box.selectionEnd, "All copy".length);
    assert.equal(box.closest("[data-layout-row]"), null, "the copy's box is its own row");
    assert.equal(box.parentElement!.previousElementSibling, rowEl("a"), "right below the original");
    await typeInto(box, "All, focused");
    await key(box, "Enter");
    assert.deepEqual(names(), ["All", "All, focused", "Union work", "Theirs"], "the copy sits right after its original");
    const views = Object.values(useInboxStore.getState().savedViews as Record<string, any>);
    const copy = views.find((v) => v.name === "All, focused")!;
    assert.deepEqual(copy.prefs, { ...(prefs as object), workspace: null }, "the copy carries the original's arrangement, and says where it opens");
    assert.ok(copy.prefs !== (useInboxStore.getState().savedViews as any).a.prefs, "not the same object");
    assert.equal(copy.shared, false);

    // Escape on a copy keeps it under the suggested name; a teammate's layout copies too, as yours.
    await click(rowEl("c").querySelector<HTMLElement>('button[aria-label="Duplicate"]')!);
    await key(input()!, "Escape");
    assert.deepEqual(names(), ["All", "All, focused", "Union work", "Theirs", "Theirs copy"]);
    const theirsCopy = Object.values(useInboxStore.getState().savedViews as Record<string, any>).find((v) => v.name === "Theirs copy")!;
    assert.equal(theirsCopy.is_mine, true);
    assert.equal(theirsCopy.shared, false);
  } finally {
    await React.act(async () => root.unmount());
  }
}, 120_000);

test("a teammate's shared layout comes off your rail with remove, and stays theirs", async () => {
  seed();
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () => root.render(<WorkbenchSection isNarrow={false} />));
    assert.deepEqual(names(), ["All", "Union", "Theirs"]);
    const remove = (id: string) => rowEl(id).querySelector<HTMLElement>('button[aria-label="Remove from your layouts"]');
    assert.equal(remove("a"), null, "your own layout deletes instead");

    await click(remove("c")!);
    assert.deepEqual(names(), ["All", "Union"]);
    assert.deepEqual(useInboxStore.getState().clientState.ui?.hidden_layouts, ["c"]);
    assert.ok((useInboxStore.getState().savedViews as any).c, "the teammate's layout itself is untouched");

    // The way back stays on the rail as long as one is hidden.
    const showHidden = () => document.querySelector<HTMLElement>("[data-show-hidden-layouts]");
    assert.equal(showHidden()!.textContent, "Show 1 hidden layout");
    await click(showHidden()!);
    assert.deepEqual(names(), ["All", "Union", "Theirs"]);
    assert.deepEqual(useInboxStore.getState().clientState.ui?.hidden_layouts, []);
    assert.equal(showHidden(), null);

    // With only a hidden teammate layout left, the way back still shows.
    useInboxStore.setState({ savedViews: { c: (useInboxStore.getState().savedViews as any).c } } as any);
    await click(remove("c")!);
    assert.deepEqual(names(), []);
    assert.equal(showHidden()!.textContent, "Show 1 hidden layout");
    await click(showHidden()!);
    assert.deepEqual(names(), ["Theirs"]);
  } finally {
    await React.act(async () => root.unmount());
    useInboxStore.getState().updateClientUI({ hidden_layouts: [] });
  }
}, 120_000);

test("sharing goes to the team the layout opens in, and neither sharing nor copying changes where it opens", async () => {
  const T1 = "a".repeat(32), T2 = "b".repeat(32);
  const before = useInboxStore.getState();
  const legacy = () => ({ ...(prefs as object) });
  useInboxStore.setState((s: any) => ({
    teams: [{ _id: T1, name: "Union" }, { _id: T2, name: "Codecast" }],
    savedViews: {
      mine: row("mine", "Mine", 1, { prefs: legacy() }),
      union: row("union", "Union", 2, { prefs: legacy(), team_id: T1 }),
      gone: row("gone", "Gone", 3, { prefs: legacy(), team_id: "c".repeat(32) }),
    },
    clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: T2, layout_order: undefined } },
  }) as any);
  const view = (id: string) => (useInboxStore.getState().savedViews as any)[id];
  const shareButton = (id: string) => rowEl(id).querySelector<HTMLElement>("[data-share-layout]")!;
  const share = (id: string) => click(shareButton(id));
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () => root.render(<WorkbenchSection isNarrow={false} />));
    assert.deepEqual(names(), ["Mine", "Union", "Gone"]);

    // Copied from inside Codecast: each copy opens where its original does.
    for (const id of ["mine", "union"]) {
      await click(rowEl(id).querySelector<HTMLElement>('button[aria-label="Duplicate"]')!);
      await key(input()!, "Enter");
    }
    const byName = (n: string) => Object.values(useInboxStore.getState().savedViews as Record<string, any>).find((v) => v.name === n)!;
    assert.deepEqual([byName("Mine copy").prefs.workspace, byName("Mine copy").team_id], [null, undefined]);
    assert.deepEqual([byName("Union copy").prefs.workspace, byName("Union copy").team_id], [T1, T1]);

    // Each button names its team before the press, and the same one after it.
    assert.deepEqual(["mine", "union", "gone"].map((id) => shareButton(id).title), ["Share with Codecast", "Share with Union", "Can't be shared: saved in a workspace you don't have access to"]);
    await share("union");
    assert.deepEqual([view("union").shared, view("union").team_id, view("union").prefs.workspace], [true, T1, T1]);
    await share("mine");
    assert.deepEqual([view("mine").shared, view("mine").team_id, view("mine").prefs.workspace], [true, T2, null], "shared with the team on screen, still opens in Personal");
    // An owner's update from Codecast moves where Union's layout opens, not who it is shared with.
    const { toast } = await import("sonner");
    await click(rowEl("union").querySelector<HTMLElement>('button[title="Update to the current layout"]')!);
    assert.equal(view("union").prefs.workspace, T2);
    const said = toast.getHistory().at(-1) as any;
    assert.deepEqual([said.title, said.description], ['"Union" now matches the current layout', "Opens in Codecast"]);
    assert.deepEqual(["mine", "union"].map((id) => shareButton(id).title), ["Stop sharing with Codecast", "Stop sharing with Union"]);
    await React.act(async () => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: undefined } } }) as any));
    assert.equal(shareButton("mine").title, "Stop sharing with Codecast");
    await share("mine");
    assert.equal(shareButton("mine").title, "Switch to a team to share this layout");
    await share("gone");
    assert.ok(!view("gone").shared, "a team you are not in cannot be shared with");
  } finally {
    await React.act(async () => root.unmount());
    useInboxStore.setState({ teams: before.teams, savedViews: before.savedViews, clientState: before.clientState } as any);
  }
}, 120_000);
