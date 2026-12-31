// The Modern bar of /changes/chg-N (docs/architecture/changes.md CH12): one page title, one way back, the kind in words
// while the change's own title is in view and that title once it has scrolled away, and the change's name on a pane strip.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/changeObjectPage.modern.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../test-helpers/missingBackend";
import { changeAnswer } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/changes/chg-1");
const TITLE = "Say why it stopped";
await installMissingBackend({ answers: { "codeChanges:get": changeAnswer(1, { workspace: `team:${TEAM_ID}`, title: TITLE }) } });
const style = { ...(await import("../../../hooks/useVisualStyle")) };
mock.module("../../../hooks/useVisualStyle", () => ({ ...style, useIsModernStyle: () => true }));
/** What the page watches scroll, and a way to say it went. */
let scrolled: ((past: boolean) => void) | null = null;
const observer = (globalThis as any).IntersectionObserver;
(globalThis as any).IntersectionObserver = class {
  constructor(cb: (e: any[]) => void) { scrolled = (past) => cb([{ isIntersecting: !past, boundingClientRect: { top: past ? -40 : 80 }, rootBounds: { height: 600 } }]); }
  observe() {} unobserve() {} disconnect() {}
};
afterAll(() => { mock.module("../../../hooks/useVisualStyle", () => style); (globalThis as any).IntersectionObserver = observer; });
await seedViewer();
const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { PaneStripSlotCtx } = await import("../../stage/paneStripSlot");
const { useInboxStore } = await import("../../../store/inboxStore");
const { default: ChangeObjectPage } = await import("../ChangeObjectPage");

let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => { scrolled = null; useInboxStore.setState({ syncRole: "solo", codeChanges: {}, codeChangeDetails: {} } as any); });
afterEach(async () => { await mounted?.unmount(); mounted = null; });
const show = async (ui: React.ReactElement) => {
  mounted = await mountSurface(<MemoryRouter>{ui}</MemoryRouter>);
  if (mounted.caught.length || mounted.uncaught.length) throw new Error(describeFailures(mounted));
};
const h1s = () => [...document.querySelectorAll("h1")].map((h) => h.textContent);

test("the bar names the kind, then the change once its own title has scrolled away; there is one h1 and one way back", async () => {
  await show(<ChangeObjectPage id="chg-1" />);
  expect(h1s()).toEqual(["Change"]);
  expect(document.querySelector("[data-change-title]")!.tagName).toBe("H2");
  expect(document.querySelectorAll("[data-cc-nav-back]")).toHaveLength(1);
  expect(document.querySelector("[data-cc-page-status]")!.textContent).toBe("chg-1");
  await act(async () => scrolled!(true));
  expect(h1s()).toEqual([TITLE]);
  await act(async () => scrolled!(false));
  expect(h1s()).toEqual(["Change"]);
});

test("a pane's strip is named by the change, and the page keeps the h1", async () => {
  const heads: Array<string | undefined> = [];
  const slot = { el: null, setHead: (h: { title: string } | null) => { if (h) heads.push(h.title); } };
  await show(<PaneStripSlotCtx.Provider value={slot}><ChangeObjectPage id="chg-1" /></PaneStripSlotCtx.Provider>);
  expect(heads.at(-1)).toBe(TITLE);
  expect(h1s()).toEqual([TITLE]);
});
