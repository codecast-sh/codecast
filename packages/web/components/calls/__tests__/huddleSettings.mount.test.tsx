import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// How a person brings Scribe to their huddles: the settings section that
// invites it to every huddle in a workspace, and the Add picker's first row.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  PointerEvent: dom.window.MouseEvent,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  FocusEvent: dom.window.FocusEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  DOMRect: class { x = 0; y = 0; width = 0; height = 0; top = 0; left = 0; right = 0; bottom = 0; static fromRect() { return {}; } },
});
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { HuddlesSection } = await import("../CallSettings");
const { openFeedTargetPicker } = await import("../useCallFeed");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});


beforeEach(() => {
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "me" }, clientStateInitialized: true, clientState: { ...s.clientState, ui: { active_team_id: "t1" } }, teams: [{ _id: "t1", name: "Codecast" }, { _id: "t2", name: "Union" }] }));
});

async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() => root.render(node));
  return { container, root, render: (n: React.ReactNode) => act(() => root.render(n)) };
}
const ui = () => useInboxStore.getState().clientState.ui as any;
const review = () => document.querySelector("[data-switch-review]") as HTMLElement | null;
const reviewButton = (text: string) => [...review()!.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement;
const confirmReview = () => act(() => reviewButton("Invite to every huddle").click());

test("Settings → Calls writes each workspace's huddle settings under its own key", async () => {
  const m = await mount(<HuddlesSection />);
  expect(m.container.textContent).toContain("Huddles in");
  expect(m.container.textContent).toContain("One Scribe per call.");
  const switchOf = (label: string) => m.container.querySelector(`[aria-label='${label}']`) as HTMLButtonElement;
  expect(m.container.querySelector("[aria-label='Open huddles on the board']")).toBeNull();
  // The workspace is a menu in the heading: its name in the title's words, each choice with its crest.
  const trigger = m.container.querySelector("[aria-label='Workspace']") as HTMLButtonElement;
  expect(trigger.textContent).toBe("Codecast");
  const menuItems = async () => {
    await act(async () => void trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    return [...document.querySelectorAll("[role=menuitem]")] as HTMLElement[];
  };
  const pickWorkspace = async (name: string) => {
    const item = (await menuItems()).find((e) => e.textContent === name)!;
    await act(() => item.click());
  };
  await pickWorkspace("Union");
  expect(trigger.textContent).toBe("Union");
  // On by default; off is one press, on again goes through the review.
  expect(switchOf("Invite Scribe to every huddle").getAttribute("aria-checked")).toBe("true");
  await act(() => switchOf("Invite Scribe to every huddle").click());
  expect(review()).toBeNull();
  expect(ui().huddleAutoScribe).toEqual({ "team:t2": false });
  await act(() => switchOf("Invite Scribe to every huddle").click());
  expect(review()!.textContent).toContain("Every huddle in Union");
  await confirmReview();
  expect(ui().huddleAutoScribe).toEqual({ "team:t2": true });
  // Personal is a choice beside the teams: the person's own huddles, keyed to them.
  const items = await menuItems();
  expect(items.map((o) => o.textContent)).toEqual(["Personal", "Codecast", "Union"]);
  await act(() => items[0].click());
  await act(() => switchOf("Invite Scribe to every huddle").click());
  expect(review()).toBeNull();
  expect(ui().huddleAutoScribe).toEqual({ "team:t2": true, "user:me": false });
  await act(() => m.root.unmount());
});

test("with no active team, Settings → Calls starts on Personal", async () => {
  useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: {} } }));
  const m = await mount(<HuddlesSection />);
  expect(m.container.querySelector("[aria-label='Workspace']")!.textContent).toBe("Personal");
  await act(() => m.root.unmount());
});

test("the Add picker offers Scribe as its first row only when the caller can invite it", () => {
  const openPalette = mock((_opts: any) => {});
  const real = useInboxStore.getState().openPalette;
  useInboxStore.setState({ openPalette } as any);
  const onScribe = mock(() => {});
  const onPick = mock(() => {});
  openFeedTargetPicker({ title: "Add to the call", gesture: "feed", onScribe, onPick });
  const pick = openPalette.mock.calls[0][0].pick;
  expect(pick.extras[0]).toMatchObject({ key: "scribe", label: "Scribe", description: "Silent agent: lays out the huddle on the board", tag: "agent", lead: true });
  pick.onPick({ kind: "extra", key: "scribe" }, { query: "" });
  expect(onScribe).toHaveBeenCalledTimes(1);
  expect(onPick).not.toHaveBeenCalled();
  openFeedTargetPicker({ title: "Add to the call", gesture: "feed", onPick });
  expect(openPalette.mock.calls[1][0].pick.extras.some((x: any) => x.key === "scribe")).toBe(false);
  useInboxStore.setState({ openPalette: real } as any);
});
