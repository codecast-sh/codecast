// ct-102842: "New session on this milestone" on Priorities opens the composer
// where it was pressed, without a detour through the inbox, and without
// waiting on the full task-page read (taskMining.webGetTaskDetail: every
// comment, linked session and live conversation) when all a compose link needs
// is whether the viewer may bind the task and where it runs.
//
// The page is drawn as the shell would draw it: the milestone's Start mark on
// /priorities, and the compose-link handler mounted on every route that may
// hold one (today only the inbox mounts it). The server never answers here, so
// the composer opens once the link's wait runs out, as it does for any slow read.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Link as RRLink, Route, Routes, useLocation, useNavigate } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/priorities", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "MouseEvent"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let pathname = "/priorities";
const visited: string[] = [];
mock.module("next/navigation", () => ({
  useRouter: () => {
    const navigate = useNavigate();
    return React.useMemo(() => ({
      replace: (url: string) => navigate(url, { replace: true }),
      push: (url: string) => navigate(url),
    }), [navigate]);
  },
  useSearchParams: () => new URLSearchParams(useLocation().search),
  usePathname: () => useLocation().pathname,
}));
mock.module("next/link", () => ({
  default: React.forwardRef(({ href, ...rest }: any, ref: any) => React.createElement(RRLink, { to: href, ref, ...rest })),
}));

// Every server read the press subscribes to, by function name. None answers.
const { getFunctionName } = await import("convex/server");
const subscribed = new Set<string>();
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvex,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  useQuery: (fn: any, args: any) => { if (args !== "skip") subscribed.add(getFunctionName(fn)); return undefined; },
  useQueries: (queries: Record<string, { query: any; args: any }>) => {
    for (const q of Object.values(queries ?? {})) subscribed.add(getFunctionName(q.query));
    return Object.fromEntries(Object.keys(queries ?? {}).map((k) => [k, undefined]));
  },
}));
const realSonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(() => {}, { loading: (_m: string, o?: { id?: string }) => o?.id ?? 1, dismiss: () => {} }),
}));

const { useInboxStore } = await import("../../store/inboxStore");
const { useComposeLink, composeLinkWait } = await import("../useComposeLink");
const { MilestoneStateMark } = await import("../../components/priorities/parts");
composeLinkWait.ms = 200;

const opened: Array<{ text?: string; context?: any }> = [];

function Where() {
  const loc = useLocation();
  pathname = loc.pathname;
  React.useEffect(() => { visited.push(loc.pathname); }, [loc.pathname]);
  return null;
}
function ComposeHost() {
  useComposeLink(true);
  return null;
}
const row = { short_id: "pri-57", plan: null } as any;
const milestone = {
  state: { kind: "start" },
  step: { key: "s2", title: "Deploy drops the eval job", refs: [{ kind: "task", id: "ct-12" }] },
  plan: { short_id: "pl-1075" },
  tasks: ["ct-12"],
} as any;

let root: Root;
afterAll(() => { root?.unmount(); closeDomWindow(dom); });
beforeEach(async () => {
  root?.unmount();
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  opened.length = 0;
  visited.length = 0;
  subscribed.clear();
  useInboxStore.setState({
    clientStateInitialized: true,
    machineRosterLive: true,
    machineRoster: [{ device_id: "d1", local_project_roots: ["/Users/me/code/app"] }] as any,
    recentProjects: [{ path: "/Users/me/code/app", count: 3, lastActive: 1 }],
    tasks: { k12: { _id: "k12", short_id: "ct-12", title: "Fix the eval job", status: "open" } } as any,
    openCompose: ((text?: string, context?: any) => { opened.push({ text, context }); }) as any,
  } as any);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/priorities"]}>
      <Where />
      <Routes>
        <Route path="/priorities" element={<><ComposeHost /><MilestoneStateMark row={row} m={milestone} /></>} />
        <Route path="/inbox" element={<ComposeHost />} />
      </Routes>
    </MemoryRouter>,
  ));
});

const press = async () => {
  const link = document.querySelector('[aria-label="New session on this milestone"]') as HTMLElement;
  expect(link).toBeTruthy();
  await act(async () => { link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
  // Past the link's wait: the composer has opened by now however slow the server is.
  await act(async () => { await new Promise((r) => setTimeout(r, composeLinkWait.ms + 100)); });
};

test("the composer opens on Priorities, where the person pressed, never by way of the inbox", async () => {
  await press();
  expect(opened.length).toBe(1);
  expect(opened[0].text).toContain("pri-57, milestone: Deploy drops the eval job");
  expect(visited).not.toContain("/inbox");
  expect(pathname).toBe("/priorities");
});

test("opening it never subscribes to the full task-page read", async () => {
  await press();
  expect(opened.length).toBe(1);
  expect([...subscribed]).not.toContain("taskMining:webGetTaskDetail");
});
