// One click on a link in an unfocused pane opens it in the app, even when the
// pane taking focus redraws the link away before its handler runs, or the link
// is a raw anchor with no handler at all.
//
// The field case (2026-12-26): a published page's pane focused beside a busy
// conversation. A click on a session pill in the conversation focused its pane
// in React's capture pass; the browser runs microtasks between listeners, so
// React redrew before its bubble pass, the pill was a new element, and nobody
// handled the click. The browser followed the href and reloaded the whole app.
// Run: cd packages/web && bun test --isolate components/stage/RedrawnLinkClick.mount.test.tsx
import { afterEach, expect, mock, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/inbox");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { flushSync } = await import("react-dom");
const { mount } = await import("../../test-helpers/prioritiesList");
const Link = (await import("../../src/compat/next-link")).default;

const TO = `/conversation/${fixtureId("crflow")}`;
const { DESKTOP_DOWNLOADS } = await import("../../lib/nativeApps");
// Addresses on this app's own origin that only the server answers.
const SERVED = [...DESKTOP_DOWNLOADS.map((d) => d.href), "/download/mac", "/api/desktop/latest", "/i/x"];
const OUT = "https://example.com/x";
let redraws = true;
mock.module("./SessionPane", () => ({ SessionPane: () => <div data-conversation-pane /> }));
const routePane = { ...(await import("../RoutePane")) };
mock.module("../RoutePane", () => ({
  ...routePane,
  // The key is what a busy conversation does to a pill when its pane takes focus: a new element in its place.
  RoutePane: ({ path, isActive }: any) => (
    <div data-route-pane={path} key={redraws ? String(isActive) : "same"}>
      <Link href={TO} data-in>in</Link>
      {/* An entity pill's shape: the link keeps its element, the icon in it does not. */}
      <Link href={TO} data-pill><span data-icon key={String(isActive)}>i</span>in</Link>
      <a href={OUT} data-out>out</a>
      {/* No handler of its own: what a session's name on a chat message was. */}
      <a href={TO} data-raw>raw</a>
      <a href="/settings/accounts" data-settings>settings</a>
      <a href="/pricing" data-public>public</a>
      {SERVED.map((href, i) => <a key={href} href={href} data-served={i}>served</a>)}
      <a href={TO} target="_blank" rel="noreferrer" data-blank>blank</a>
    </div>
  ),
}));

const { useInboxStore } = await import("../../store/inboxStore");
const { leavesOf } = await import("../../store/stageSplit");
const { stageFocus, stageRenderLayout } = await import("../../lib/stage");
const { installOpenIntent } = await import("../../lib/openIntent");
const StageSplitView = (await import("./StageSplitView")).default;

const state = () => useInboxStore.getState();
const tab = () => state().tabs.find((t) => t.id === "t1")!;
const leaves = () => leavesOf(tab().layout!);
function Stage() {
  const t = useInboxStore((s) => s.tabs.find((x) => x.id === "t1")!);
  return <StageSplitView tab={t} layout={stageRenderLayout(t, false)} isTabActive />;
}

let page: Awaited<ReturnType<typeof mount>> | null = null;
let uninstall = () => {};
afterEach(async () => {
  uninstall();
  uninstall = () => {};
  await page?.unmount();
  page = null;
  delete (window as any).__CODECAST_ELECTRON__;
  useInboxStore.setState({ settingsModalSection: null } as any);
});

/** Click `sel` in the unfocused left pane; React's capture-pass update lands before its bubble pass. */
async function clickUnfocused(sel: string, init: MouseEventInit = {}, shell?: Record<string, unknown>) {
  window.history.replaceState(null, "", "/docs");
  useInboxStore.setState({ tabs: [{ id: "t1", title: "Tasks", path: "/tasks", createdAt: 0 }], activeTabId: "t1", stagePick: null } as any);
  state().stageInsertLeaf("root", "right", "/docs");
  const [left, right] = leaves();
  stageFocus(right.id);
  page = await mount(<Stage />, "/docs");
  uninstall = installOpenIntent();
  if (shell) (window as any).__CODECAST_ELECTRON__ = shell;
  const link = page.container.querySelector(`[data-stage-leaf="${left.id}"] ${sel}`) as HTMLAnchorElement;
  const flush = () => flushSync(() => {});
  document.addEventListener("click", flush, { capture: true, once: true });
  let root: Element = link;
  while (root.parentElement && root.parentElement !== document.body) root = root.parentElement;
  root.addEventListener("click", flush, { capture: true, once: true });
  const click = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: 1, ...init });
  // Read before jsdom would follow the href.
  let handled = false;
  const seen = (e: Event) => { handled = e.defaultPrevented; e.preventDefault(); };
  window.addEventListener("click", seen, { once: true });
  await act(async () => { link.dispatchEvent(click); });
  return { handled, redrawn: !link.isConnected, left: left.id };
}

test("a link redrawn away by its pane taking focus still opens in the app, in that pane", async () => {
  redraws = true;
  const { handled, redrawn, left } = await clickUnfocused("[data-in]");
  expect({ handled, redrawn }).toEqual({ handled: true, redrawn: true });
  expect(leaves().map((l) => l.path)).toEqual([TO, "/docs"]);
  expect(tab().focusedLeafId).toBe(left);
});

test("a link whose pressed icon alone is redrawn opens in the app, in that pane", async () => {
  redraws = false;
  const { handled, redrawn, left } = await clickUnfocused("[data-pill] [data-icon]");
  expect({ handled, redrawn }).toEqual({ handled: true, redrawn: true });
  expect(leaves().map((l) => l.path)).toEqual([TO, "/docs"]);
  expect(tab().focusedLeafId).toBe(left);
});

test("a link that kept its element opens once, by its own handler", async () => {
  redraws = false;
  const before = window.history.length;
  const { handled } = await clickUnfocused("[data-in]");
  expect(handled).toBe(true);
  expect(leaves().map((l) => l.path)).toEqual([TO, "/docs"]);
  expect(window.history.length - before).toBe(1);
});

test("a redrawn link that leaves the app stays the browser's to follow", async () => {
  redraws = true;
  const { handled, redrawn } = await clickUnfocused("[data-out]");
  expect({ handled, redrawn }).toEqual({ handled: false, redrawn: true });
});

test("a raw in-app link with no handler opens in the app instead of reloading it", async () => {
  redraws = false;
  const { handled } = await clickUnfocused("[data-raw]");
  expect(handled).toBe(true);
  expect(leaves().map((l) => l.path)).toEqual([TO, "/docs"]);
});

test("a raw link to a page outside the shell, or to a new window, stays the browser's to follow", async () => {
  redraws = false;
  expect((await clickUnfocused("[data-public]")).handled).toBe(false);
  await page?.unmount();
  uninstall();
  expect((await clickUnfocused("[data-blank]")).handled).toBe(false);
});

test("a download, or any address only the server answers, stays the browser's to follow", async () => {
  redraws = false;
  expect(DESKTOP_DOWNLOADS.length).toBeGreaterThan(1);
  for (const i of SERVED.keys()) {
    uninstall();
    await page?.unmount();
    const { handled } = await clickUnfocused(`[data-served="${i}"]`);
    expect({ href: SERVED[i], handled, panes: leaves().map((l) => l.path) }).toEqual({ href: SERVED[i], handled: false, panes: ["/tasks", "/docs"] });
  }
});

test("a raw link to a settings section opens the settings modal in place", async () => {
  redraws = false;
  expect((await clickUnfocused("[data-settings]")).handled).toBe(true);
  expect(state().settingsModalSection).toBe("accounts");
  // The address the clicked pane already had; the settings path is never visited.
  expect(window.location.pathname).toBe("/tasks");
  expect(leaves().map((l) => l.path)).toEqual(["/tasks", "/docs"]);
});

test("a raw link in a detached window moves that window's router, and no tab", async () => {
  redraws = false;
  let arrived = 0;
  const onPop = () => { arrived++; };
  window.addEventListener("popstate", onPop);
  const { handled } = await clickUnfocused("[data-raw]", {}, { isTabWindow: true });
  window.removeEventListener("popstate", onPop);
  expect(handled).toBe(true);
  expect(window.location.pathname).toBe(TO);
  expect(arrived).toBe(1);
  expect(tab().path).not.toBe(TO);
});

test("a raw link in a detached window goes to the window that owns the page", async () => {
  redraws = false;
  const sent: string[] = [];
  const routeNavigate = (path: string) => { sent.push(path); return Promise.resolve(true); };
  const { handled } = await clickUnfocused("[data-raw]", {}, { isTabWindow: true, routeNavigate });
  expect(handled).toBe(true);
  expect(sent).toEqual([TO]);
  expect(window.location.pathname).toBe("/docs");
});
