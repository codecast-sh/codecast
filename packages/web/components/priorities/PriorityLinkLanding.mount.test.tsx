// ct-111192: a session link on /priorities lands where the person can tell
// they are in the right place. Replay rp-39170: Priorities pinned as a pane
// beside a conversation; a click on "Christmas gift logistics" first wrote the
// conversation the person had just left into the address bar, then the one
// clicked, and the window title named a third session ("Daily done-enough
// priority", the inbox's pointer) instead of the one on screen.
//
// Proves, through the real link, stage and window title:
//   1. the click never puts the previous conversation in the address bar;
//   2. the window title names the clicked session.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityLinkLanding.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { leavesOf } = await import("../../store/stageSplit");
const { stageFocus } = await import("../../lib/stage");
const { HISTORY, mount, row, sess } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");
const { WindowTitle } = await import("../WindowTitle");

const PREV = fixtureId("jx7prevfamilyplans");
const GIFT = fixtureId("jx7giftlogistics");
const POINTER = fixtureId("jx7doneenoughdaily");
const TITLES: Record<string, string> = {
  [PREV]: "Christmas family plans",
  [GIFT]: "Christmas gift logistics",
  [POINTER]: "Daily done-enough priority",
};

const ROWS = [
  row(1, "Christmas logistics", 1, [
    sess("jx7prevfamilyplans", TITLES[PREV], "idle", 20),
    sess("jx7giftlogistics", TITLES[GIFT], "idle", 20),
  ]),
];

const tab = () => useInboxStore.getState().tabs.find((t: any) => t.id === useInboxStore.getState().activeTabId)!;
const paths = () => leavesOf(tab().layout!).map((l: any) => l.path);

// The pointer is the session the inbox last showed: the conversation the
// person just left, or another one the rail holds (the replay's case).
for (const pointer of [PREV, POINTER]) {
  test(`a session link from a pinned Priorities pane lands on that session, named as itself (pointer: ${TITLES[pointer]})`, async () => {
    const now = Date.now();
    useInboxStore.setState((s: any) => ({
      sessions: {
        ...s.sessions,
        ...Object.fromEntries(Object.entries(TITLES).map(([id, title]) => [id, { _id: id, session_id: `s-${id}`, title, agent_type: "claude_code", message_count: 4, updated_at: now, started_at: now - 60_000, is_idle: true }])),
      },
      currentSessionId: pointer,
      tabs: [{ id: "t1", title: "Priorities", path: "/priorities", createdAt: 0 }],
      activeTabId: "t1",
    }));
    // Priorities pinned on the left, the conversation just left on the right; the person is on Priorities.
    useInboxStore.getState().stageInsertLeaf("root", "right", `/conversation/${PREV}`);
    const [left] = leavesOf(tab().layout!);
    useInboxStore.getState().stageSetLeafPinned(left.id, true);
    stageFocus(left.id);
    window.history.replaceState(null, "", "/priorities");

    const writes: string[] = [];
    const push = window.history.pushState.bind(window.history);
    const replace = window.history.replaceState.bind(window.history);
    window.history.pushState = (state: any, unused: string, url?: string | URL | null) => { writes.push(String(url)); push(state, unused, url); };
    window.history.replaceState = (state: any, unused: string, url?: string | URL | null) => { writes.push(String(url)); replace(state, unused, url); };

    const page = await mount(<><PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" /><WindowTitle /></>);
    try {
      const link = page.container.querySelector(`a[data-item-link][href="/conversation/${GIFT}"]`) as HTMLAnchorElement;
      expect(link).not.toBeNull();
      await act(async () => { link.dispatchEvent(new (window as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });

      // The clicked session is what the stage shows beside the pin.
      expect(paths()).toEqual(["/priorities", `/conversation/${GIFT}`]);
      expect(window.location.pathname).toBe(`/conversation/${GIFT}`);
      // Both misses reported together:
      // 1. no stop at the conversation the person just left;
      // 2. the window names the session on screen, not the inbox's pointer.
      expect({
        addressBarStopsAtPrevious: writes.filter((u) => u.includes(PREV)),
        windowTitleNamesClicked: document.title.includes(TITLES[GIFT]) ? true : document.title,
      }).toEqual({ addressBarStopsAtPrevious: [], windowTitleNamesClicked: true });
    } finally {
      window.history.pushState = push;
      window.history.replaceState = replace;
      await page.unmount();
    }
  }, 30_000);
}
