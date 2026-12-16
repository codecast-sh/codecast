// The inbox claims the shell's /conversation/ path only while it is the active
// pane. Once it unmounts or loses focus, a session pane on a split stage owns
// that path, so the sidebar and the priorities list light the session that
// pane shows, never the inbox's old pointer. Left behind, the claim lit one
// session in both highlights beside a pane showing another.
// Run: cd packages/web && bun test --isolate components/__tests__/inboxSourceClaim.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, mountSurface, seedCachedSession, seedViewer } from "../../test-helpers/missingBackend";

const { mountPage } = installDom("https://app.test/inbox");
await installMissingBackend();
await seedViewer();

const React = await import("react");
const { useInboxStore } = await import("../../store/inboxStore");
const { sessionListActiveIdOf } = await import("../../lib/inboxRouting");
const { TabParamsCtx } = await import("../../lib/tabParams");
const { default: InboxPage } = await import("../../app/inbox/page");

const ATTENDED = fixtureId("inboxattended");
const PANE = fixtureId("stagepaneshown");
await seedCachedSession(ATTENDED, "The inbox's session", [{ role: "user", content: "hi" }]);
await seedCachedSession(PANE, "The session pane's session", [{ role: "user", content: "hello" }]);

const attend = () => useInboxStore.setState({ currentSessionId: ATTENDED, showMySessions: false, viewingDismissedId: null } as any);
/** What the sidebar and priorities light with a split stage's session pane focused. */
const litOnStage = () => sessionListActiveIdOf(useInboxStore.getState(), `/conversation/${PANE}`);

test("after the inbox page unmounts, the session pane's session is the one lit", async () => {
  attend();
  const page = await mountPage(`/inbox?s=${ATTENDED}`, { inbox: <InboxPage /> });
  try {
    await page.waitFor(() => useInboxStore.getState().currentConversation.source === "inbox");
    expect(useInboxStore.getState().currentConversation.source).toBe("inbox");
  } finally {
    await page.unmount();
  }
  expect(useInboxStore.getState().currentSessionId).toBe(ATTENDED);
  expect(useInboxStore.getState().currentConversation.source).toBeUndefined();
  // The project context stays for the next new session.
  expect(useInboxStore.getState().currentConversation.projectPath).toBe("/src/app");
  expect(litOnStage()).toBe(PANE);
}, 120_000);

test("an inbox pane that loses focus gives up the claim, and takes it back on focus", async () => {
  attend();
  const ctx = (isActive: boolean) => ({ tabId: "t1", pathname: "/inbox", params: {}, searchParams: new URLSearchParams(`s=${ATTENDED}`), isActive, isVisible: true });
  const { QueuePageClient } = await import("../../app/inbox/QueuePageClient");
  const { MemoryRouter } = await import("react-router");
  const tree = (isActive: boolean) => (
    <MemoryRouter initialEntries={[`/inbox?s=${ATTENDED}`]}>
      <TabParamsCtx.Provider value={ctx(isActive)}><QueuePageClient /></TabParamsCtx.Provider>
    </MemoryRouter>
  );
  let rerender!: (active: boolean) => void;
  function Host() {
    const [active, setActive] = React.useState(true);
    rerender = setActive;
    return tree(active);
  }
  const page = await mountSurface(<Host />);
  try {
    await page.waitFor(() => useInboxStore.getState().currentConversation.source === "inbox");
    expect(useInboxStore.getState().currentConversation.source).toBe("inbox");
    await (React as any).act(async () => rerender(false));
    expect(useInboxStore.getState().currentConversation.source).toBeUndefined();
    expect(litOnStage()).toBe(PANE);
    await (React as any).act(async () => rerender(true));
    expect(useInboxStore.getState().currentConversation.source).toBe("inbox");
  } finally {
    await page.unmount();
  }
}, 120_000);
