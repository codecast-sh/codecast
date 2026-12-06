// ct-106461: a decision opened from the Org page's session drawer, with an
// image preview open inside it. Each Escape closes one layer: the first the
// preview, the second the decision (back to Org, the same session still in
// the drawer). The second must not also move the drawer home.
//
// Why one press reached two layers: the decision's Esc (useDetailEscClose, a
// document listener) navigates back to /org?session=…, and a browser drains
// microtasks between one listener and the next, so React draws the Org page
// before the same keydown reaches window. OrgChart's own Esc listener is
// added to window as the page mounts, the browser still calls it for that
// press (a target's listeners are read when the event reaches it), and it
// acts on a key the decision already took. jsdom has no such checkpoint when
// a script dispatches, so `browserCheckpoints` flushes React's sync work after
// each keydown listener, as the browser's checkpoint does.
// React Flow, the feeders and the drawer's conversation are mocked as in
// OrgChart.closeProposal.mount.test.tsx.
// Run: cd packages/web && bun test --isolate components/org/OrgChart.escAfterDecision.mount.test.tsx
import { test, expect, afterAll, mock } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/decisions/sd-1", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLAnchorElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLImageElement", "SVGElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "MouseEvent", "KeyboardEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage", "DOMMatrixReadOnly"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const h = React.createElement;
const { act } = React;
const { flushSync } = await import("react-dom");

const { ORG_FIXTURE_WITH_HEAD } = await import("./orgFixture");
const tree: any = ORG_FIXTURE_WITH_HEAD;
const SESSION = "fixture-growth-conv";

// The app's router: a push records the move and shows the new page, as the tab router does.
let route = "/decisions/sd-1";
const nav: string[] = [];
let showRoute: (path: string) => void = () => {};
const goTo = (verb: string, p: string) => { nav.push(`${verb} ${p}`); route = p; showRoute(p); };
const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}) }));
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...realNav,
  useRouter: () => ({ push: (p: string) => goTo("push", p), replace: (p: string) => goTo("replace", p), back: () => nav.push("back") }),
  useSearchParams: () => new URLSearchParams(route.split("?")[1] ?? ""),
}));
const realTree = { ...(await import("../../hooks/useSyncOrgTree")) };
mock.module("../../hooks/useSyncOrgTree", () => ({ ...realTree, useSyncOrgTree: () => ({ tree, ready: true, missing: false, refused: false, retry() {} }) }));
const realProjects = { ...(await import("../../hooks/useSyncProjects")) };
mock.module("../../hooks/useSyncProjects", () => ({ ...realProjects, useSyncProjects: () => {} }));
const realProposals = { ...(await import("../../hooks/useSyncOrgProposals")) };
mock.module("../../hooks/useSyncOrgProposals", () => ({ ...realProposals, useSyncOrgProposal: () => ({ ready: true, missing: false }) }));
const realHealth = { ...(await import("../../hooks/useSyncOrgHealth")) };
mock.module("../../hooks/useSyncOrgHealth", () => ({ ...realHealth, useSyncOrgHealth: () => ({ health: null, ready: true, missing: false, refresh: async () => {} }) }));
const realUnder = { ...(await import("../../hooks/useOrgSessionsUnder")) };
mock.module("../../hooks/useOrgSessionsUnder", () => ({ ...realUnder, useOrgSessionsUnder: () => ({ data: undefined }) }));
mock.module("./OrgGraph", () => ({ OrgGraph: (props: any) => h("div", { "data-graph-lens": props.lens }) }));
const realAnchor = { ...(await import("../anchor/AnchorConversation")) };
mock.module("../anchor/AnchorConversation", () => ({ ...realAnchor, AnchorConversation: (props: any) => h("div", { "data-thread": props.conversationId }) }));

/** The browser's microtask checkpoint after each keydown listener: React's pending sync work commits there. */
function browserCheckpoints() {
  const wrapped = new WeakMap<object, EventListener>();
  for (const target of [dom.window.document, dom.window] as EventTarget[]) {
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    target.addEventListener = ((type: string, l: any, opts?: any) => {
      if (type !== "keydown" || typeof l !== "function") return add(type, l, opts);
      let w = wrapped.get(l);
      if (!w) { w = (e: Event) => { l(e); flushSync(() => {}); }; wrapped.set(l, w); }
      return add(type, w, opts);
    }) as any;
    target.removeEventListener = ((type: string, l: any, opts?: any) => remove(type, (type === "keydown" && wrapped.get(l)) || l, opts)) as any;
  }
}
browserCheckpoints();

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { OrgChart } = await import("./OrgChart");
const { DetailSplitLayout } = await import("../DetailSplitLayout");
const { MarkdownImg } = await import("../tools/MarkdownImages");
const { MemoryRouter } = await import("react-router");

const q = (sel: string, root: ParentNode = document) => root.querySelector(sel) as HTMLElement | null;

function seedStore() {
  const st = useInboxStore.getState() as any;
  useInboxStore.setState({
    currentUser: { ...(st.currentUser ?? {}), _id: "fixture-user-me" },
    orgTree: tree,
    clientState: { ...st.clientState, ui: { ...(st.clientState?.ui ?? {}), org_view: "people", org_panel: undefined, active_team_id: "fixture-team" } },
    updateClientUI: (partial: any) => {
      const s2 = useInboxStore.getState() as any;
      useInboxStore.setState({ clientState: { ...s2.clientState, ui: { ...s2.clientState.ui, ...partial } } } as any);
    },
  } as any);
}

/** The tab's page: the decision over the Decisions list, or the Org page, by the route. */
function Page() {
  const [path, setPath] = React.useState(route);
  showRoute = setPath;
  if (path.startsWith("/decisions/")) {
    // The decision was opened from the Org drawer's session: closing it goes back there.
    return h(DetailSplitLayout, { list: h("div", null, "decisions"), closeHref: `/org?session=${SESSION}` },
      h("div", { "data-decision-doc": "" }, h(MarkdownImg, { src: "/api/files/before-after.png", alt: "Før og efter: leadfeed" })));
  }
  return h(OrgChart);
}

const esc = () => act(async () => {
  document.body.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});

test("Esc twice after opening an image inside a decision opened from the Org drawer: preview, then decision, and the drawer keeps its session", async () => {
  seedStore();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => { root.render(h(MemoryRouter, null, h(Page))); });

  // The person clicks the image in the decision's body: its preview opens over the page.
  await act(async () => { q("[data-decision-doc] img", el)!.click(); });
  expect(q('[aria-modal="true"][aria-label="Image preview"]')).not.toBeNull();

  // First Esc: only the preview closes; the decision stays.
  await esc();
  expect(q('[aria-modal="true"][aria-label="Image preview"]')).toBeNull();
  expect(q("[data-decision-doc]", el)).not.toBeNull();
  expect(nav).toEqual([]);

  // Second Esc: the decision closes back to Org, with the same session still in the drawer.
  await esc();
  expect(nav).toEqual([`push /org?session=${SESSION}`]);
  expect(q("[data-org-panel='session']", el)).not.toBeNull();

  await act(async () => { root.unmount(); });
  el.remove();
});
