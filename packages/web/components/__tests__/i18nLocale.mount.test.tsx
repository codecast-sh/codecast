// The interface language, mounted. A person picks 简体中文 and what is on
// screen changes language with no reload: the rail, the notifications panel,
// <html lang>, and the shared formatters that read the active locale. Picking
// English again changes it back the same way.
// Run: cd packages/web && bun test --isolate components/__tests__/i18nLocale.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html lang='en'><body><div id='root'></div></body></html>", { url: "http://localhost/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  MutationObserver: dom.window.MutationObserver,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { formatRelative } = await import("@codecast/shared/time");
const { useInboxStore } = await import("../../store/inboxStore");
const { LocaleSync } = await import("../LocaleSync");
const { ModernNavView, RegistryNavSection } = await import("../sidebar/ModernNav");
const { NotificationList } = await import("../notifications/NotificationList");

afterAll(() => {
  useInboxStore.setState({ clientState: { ui: {} } } as any);
  closeDomWindow(dom);
  restoreGlobals();
});

const shut = { items: [], expanded: false, onToggle: () => {} };
const ALL = { chat: true, calls: true, changes: true, org: true, line: true, priorities: true, team: true, staff: true } as const;
const noop = () => {};

function pick(locale: "en" | "zh-CN") {
  useInboxStore.setState({ clientState: { ui: { locale } } } as any);
}

test("choosing 简体中文 changes the language of what is on screen, and English changes it back", async () => {
  pick("zh-CN");
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  const row = (id: "inbox" | "decisions" | "threads") => <RegistryNavSection id={id} isActive={false} isNarrow={false} />;
  const screen = (
    <ConvexProvider client={offlineConvexClient()}>
      <MemoryRouter>
        <LocaleSync />
        <ModernNavView isNarrow={false} onMore={noop} live={{ inbox: row("inbox"), decisions: row("decisions"), threads: row("threads") }} activeId={null} gates={ALL} tasks={shut} docs={shut} />
        <NotificationList notifications={[]} unreadCount={0} onOpen={noop} onViewAll={noop} floating={false} />
      </MemoryRouter>
    </ConvexProvider>
  );
  await act(async () => root.render(screen));

  const text = () => host.textContent ?? "";
  expect(document.documentElement.lang).toBe("zh-CN");
  expect(text()).toContain("收件箱");
  expect(text()).toContain("决策");
  expect(text()).toContain("工作");
  expect(text()).toContain("更多");
  expect(text()).toContain("通知");
  expect(text()).toContain("暂无通知");
  // The shared formatters follow the same choice, for code outside a render.
  expect(formatRelative(Date.now() - 5 * 60_000)).toBe("5分钟前");

  await act(async () => pick("en"));
  expect(document.documentElement.lang).toBe("en");
  expect(text()).toContain("Inbox");
  expect(text()).toContain("Decisions");
  expect(text()).toContain("Work");
  expect(text()).toContain("More");
  expect(text()).toContain("No notifications yet");
  expect(text()).not.toContain("收件箱");
  expect(formatRelative(Date.now() - 5 * 60_000)).toBe("5m ago");

  await act(async () => root.unmount());
});
