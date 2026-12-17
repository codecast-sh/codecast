// ct-112453 (replay rp-39569): with /priorities and a conversation split, the
// person opened Files from the conversation and pressed its "Close pane".
// Focus and the address jumped to /priorities, the first pane, instead of
// back to the conversation they were in. This presses the real button, wired
// as StageSplitView wires it (stageClose), and reads the window's address.
// Run: cd packages/web && bun test --isolate components/stage/__tests__/paneCloseFocus.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installModernDom, styleValue } from "../../../test-helpers/modernDom";

installModernDom("https://app.test/priorities");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ThemeContext } = await import("../../ThemeProvider");
const { useInboxStore } = await import("../../../store/inboxStore");
const { stageClose } = await import("../../../lib/stage");
const { PaneControls } = await import("../PaneControls");

const CONV = "/conversation/jx7abc00nvbf8jnk1234567890abcdef";
const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
});

const activeTab = () => {
  const s = useInboxStore.getState();
  return s.tabs.find((t) => t.id === s.activeTabId)!;
};

test("Close pane on Files sends focus and the address back to the conversation, not /priorities", async () => {
  useInboxStore.setState({
    tabs: [{ id: "t1", path: "/priorities", title: "", createdAt: 0 }],
    activeTabId: "t1",
  } as any);
  const s = useInboxStore.getState();
  const conv = s.stageInsertLeaf("root", "right", CONV)!;
  const files = s.stageInsertLeaf({ leafId: conv }, "right", "/files")!;
  window.history.replaceState(null, "", "/files");

  root = createRoot(host);
  await act(() => root!.render(
    <ThemeContext.Provider value={styleValue("classic")}>
      <PaneControls leafId={files} onClose={() => stageClose(files)} />
    </ThemeContext.Provider>,
  ));
  const close = host.querySelector<HTMLElement>("[aria-label='Close pane']");
  expect(close).toBeTruthy();
  await act(async () => close!.click());

  expect(activeTab().focusedLeafId).toBe(conv);
  expect(activeTab().path).toBe(CONV);
  expect(window.location.pathname).toBe(CONV);
});
