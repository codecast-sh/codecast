// The full notes' topic sections in the room thread: a section link opens the
// folds and lights its section, and each section copies as text or as a link.
// Run: bun test components/calls/__tests__/recapTopicLinks.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// mock.module is process global, so the real module goes back in afterAll.
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQueries: () => ({}),
  useQuery: () => undefined,
  useMutation: () => async () => {},
  useConvex: () => ({ mutation: async () => {} }),
}));
const { useInboxStore } = await import("../../../store/inboxStore");
const { RoomThread } = await import("../RoomThread");
const { RecapFullNotes } = await import("../RecapNotes");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
// The composer measures its own row; jsdom has no observer to do it with.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(dom.window as any).ResizeObserver = TestResizeObserver;
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: TestResizeObserver,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
// jsdom has no execCommand, copyText's fallback, so a refused write stays refused.
(dom.window.document as any).execCommand = () => false;
const { createRoot } = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
  mock.module("convex/react", () => realConvexReact);
});

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(() => root.render(node));
  return { container, unmount: () => act(() => root.unmount()) };
}
function setClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(dom.window.navigator, "clipboard", { configurable: true, value: { writeText } });
}

const START = 1_700_000_000_000;
const seg = (seq: number, speaker: string, text: string, t0: number) => ({
  seq,
  speaker_id: speaker.toLowerCase(),
  speaker_name: speaker,
  text,
  t0,
  t1: t0 + 2000,
  at: START + t0,
});

test("a clipboard that refuses never shows the copied check", async () => {
  setClipboard(() => Promise.reject(new Error("refused")));
  const notes = {
    brief: "b", overview: "o", decisions: [], open_questions: [], disagreements: [], facts: [],
    topics: [{ title: "Infra pain", gist: "Deploys are blocked.", points: [], from: 0, to: 0 }],
  };
  const r = await render(<RecapFullNotes notes={notes} segments={[seg(0, "Ashot", "first line", 0)]} callId="cl-294" focus="topic-0" />);
  try {
    for (const label of ["Copy this section", "Copy a link to this section"]) {
      const btn = r.container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
      await act(async () => {
        btn.click();
        await new Promise((res) => setTimeout(res, 10));
      });
      expect(btn.title).toBe(label);
      expect(btn.querySelector(".lucide-check")).toBeNull();
    }
  } finally {
    await r.unmount();
  }
});

test("a topic link opens both recap and full notes, flashes the section, and copies text and link", async () => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, liveRooms: [] } as any);
  const copied: string[] = [];
  setClipboard(async (text) => void copied.push(text));
  const notes = {
    brief: "Infra and prompting.",
    overview: "Overview text.",
    topics: [
      { title: "Infra pain", gist: "Deploys are blocked.", points: ["Limits hit"], from: 0, to: 1 },
      { title: "Prompting agents", gist: "Be more persistent.", points: ["Bake it into prompts"], from: 2, to: 3 },
    ],
    decisions: [],
    open_questions: [],
    disagreements: [],
    facts: [],
  };
  const r = await render(
    <RoomThread
      roomKey="session:conv_room"
      call={{
        _id: "t1",
        started_at: START,
        action_items: [],
        routes: [],
        short_id: "cl-294",
        status: "ended",
        summary: "Infra and prompting summary.",
        segments: [
          seg(0, "Ashot", "first line", 60_000),
          seg(1, "Ashot", "second line", 120_000),
          seg(2, "Cam", "third line", 225_000),
          seg(3, "Cam", "fourth line", 300_000),
        ],
        notes,
      }}
      rows={[]}
      liveTranscriptId={null}
      surface="page"
      seated={false}
      focus={{ kind: "topic", index: 1 }}
    />,
  );
  try {
    const topicEl = r.container.querySelector<HTMLElement>('[data-call-anchor="topic-1"]');
    expect(topicEl).not.toBeNull();
    // Wait past the 60ms landing timer so the flash applies.
    await new Promise((res) => setTimeout(res, 90));
    expect(topicEl!.classList.contains("cc-msg-flash")).toBe(true);

    const copyBtn = topicEl!.querySelector<HTMLButtonElement>('button[aria-label="Copy this section"]');
    const linkBtn = topicEl!.querySelector<HTMLElement>('[aria-label="Copy a link to this section"]');
    expect(copyBtn).not.toBeNull();
    expect(linkBtn).not.toBeNull();

    await act(async () => copyBtn!.click());
    await act(async () => linkBtn!.click());
    expect(copied[0]).toBe("### Prompting agents (3:45–5:02)\n\nBe more persistent.\n\n- Bake it into prompts");
    expect(copied[1]).toContain("/calls/cl-294?part=topic-2");
    expect(copyBtn!.title).toBe("Section copied");
    expect(linkBtn!.title).toBe("Link copied");
  } finally {
    await r.unmount();
  }
});
