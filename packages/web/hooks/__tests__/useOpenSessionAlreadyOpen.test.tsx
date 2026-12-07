import { afterAll, describe, expect, it } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
// Loaded before the DOM globals: the store boots its cache hydrate when it
// first loads under a window, and that rebinds dispatch under later files.
import { useInboxStore } from "../../store/inboxStore";

// ct-106877: on the inbox, clicking the rail row of the session that is
// already open did nothing (replay rp-37209: two clicks on the open row, then
// the person went for the small PR link inside it). The rail row opens through
// useOpenSession; opening the session already on stage must still answer the
// click: it takes the person to the latest turn and puts them in the composer.
const { JSDOM } = await import("jsdom");
const dom = new JSDOM(
  "<!doctype html><html><body><div id='root'></div><form><textarea data-chat-input></textarea></form><button id='row'>row</button></body></html>",
  { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true },
);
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

const ID = "m".repeat(32);
const prior = useInboxStore.getState();
let open: ((id: string) => void) | null = null;
function Probe() {
  open = useOpenSession();
  return null;
}

afterAll(() => {
  useInboxStore.setState(prior, true);
  dom.window.close();
  restoreGlobals();
});

describe("useOpenSession on the session already open", () => {
  it("a click on the open session's row lands the person in its composer", async () => {
    useInboxStore.setState({
      tabs: [{ id: "tab_1", path: "/inbox" }],
      activeTabId: "tab_1",
      sessions: { [ID]: { _id: ID, title: "Manuel - Deal Assistant" } },
    } as any);
    // Open it the way the first click did: the view-motion guard reverts a raw pointer write.
    useInboxStore.getState().setCurrentSession(ID);
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><Probe /></MemoryRouter>));
    // The click put focus on the row, as a real click does.
    (document.getElementById("row") as HTMLButtonElement).focus();
    expect(useInboxStore.getState().currentSessionId).toBe(ID);

    await act(async () => open!(ID));

    expect(useInboxStore.getState().currentSessionId).toBe(ID);
    expect(document.activeElement).toBe(document.querySelector("[data-chat-input]"));
    await act(async () => root.unmount());
  });
});
