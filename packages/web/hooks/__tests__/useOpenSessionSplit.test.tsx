import { afterAll, describe, expect, it } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
// Loaded before the DOM globals: the store boots its cache hydrate when it
// first loads under a window, and that rebinds dispatch under later files.
import { useInboxStore } from "../../store/inboxStore";

// A split stage of priorities (pinned, focused) beside one conversation pane: every
// session opened goes to the conversation pane. A fork used to return early,
// moving only the store's pointer, so the pane never showed it.
const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/priorities", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useOpenSession } = await import("../useOpenSession");

const A = "a".repeat(32);
const FORK = "f".repeat(32);
const prior = useInboxStore.getState();
let open: ((id: string) => void) | null = null;
function Probe() {
  open = useOpenSession();
  return null;
}

afterAll(() => {
  // Later files in the same run share this store.
  useInboxStore.setState(prior, true);
  dom.window.close();
  restoreGlobals();
});

describe("useOpenSession on a split stage", () => {
  it("opens a fork in the conversation pane beside a pinned, focused priorities pane", async () => {
    const layout = {
      type: "split", id: "b", dir: "row", sizes: [50, 50],
      children: [{ type: "leaf", id: "left", path: "/priorities", pinned: true }, { type: "leaf", id: "right", path: `/conversation/${A}` }],
    };
    useInboxStore.setState({
      tabs: [{ id: "tab_1", path: "/priorities", layout, focusedLeafId: "left" }],
      activeTabId: "tab_1",
      sessions: { [A]: { _id: A, title: "A" }, [FORK]: { _id: FORK, title: "Fork", forked_from: A } },
    } as any);
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<MemoryRouter initialEntries={["/priorities"]}><Probe /></MemoryRouter>));
    await act(async () => open!(FORK));
    const tab = useInboxStore.getState().tabs[0] as any;
    expect(tab.layout.children.map((l: any) => l.path)).toEqual(["/priorities", `/conversation/${FORK}`]);
    expect(tab.focusedLeafId).toBe("right");
    expect(useInboxStore.getState().stagePick).toBeFalsy();
    await act(async () => root.unmount());
  });
});
