// The triggers page stays mounted behind other tabs. Its history is read when
// the page is on screen, over HTTP, and never held as a subscription.
import "fake-indexeddb/auto";
import { afterAll, expect, mock, setSystemTime, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/triggers", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => { setSystemTime(); closeDomWindow(dom); });

const React = await import("react");
const { getFunctionName } = await import("convex/server");
const authReal = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...authReal, useAuthToken: () => "test-reader" }));
const convexReal = { ...(await import("convex/react")) };
const client = { url: "https://convex.test", query: async () => null };
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => client, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
const reads: string[] = [];
const httpReal = { ...(await import("../../lib/httpQuery")) };
mock.module("../../lib/httpQuery", () => ({ ...httpReal, httpQuery: async (fn: any) => {
  reads.push(getFunctionName(fn));
  return [{ _id: "rx700000000000000000000000000001", status: "completed", title: "Nightly sweep", _creationTime: 1 }];
} }));
let onScreen = true;
const presenceReal = { ...(await import("../usePagePresence")) };
mock.module("../usePagePresence", () => ({ ...presenceReal, useTabVisible: () => onScreen }));
const subscribed: unknown[] = [];
const queryReal = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({ ...queryReal, useQueryNoThrow: (fn: any, args: unknown) => { if (args !== "skip") subscribed.push(getFunctionName(fn)); return { data: undefined }; } }));

const { useSyncTriggerHistory } = await import("../useSyncTriggers");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");
const { act } = React;
function Probe() { useSyncTriggerHistory(); return null; }

test("reads on arrival, not while hidden, and again when shown after a minute", async () => {
  useInboxStore.setState({ agentTasks: {} } as any);
  const root = createRoot(document.getElementById("root")!);
  const show = (visible: boolean) => act(async () => { onScreen = visible; root.render(React.createElement(Probe)); await new Promise((r) => setTimeout(r, 0)); });
  const start = Date.now();
  setSystemTime(new Date(start));
  await show(true);
  expect(reads).toEqual(["agentTasks:webList"]);
  expect(Object.values((useInboxStore.getState() as any).agentTasks).map((t: any) => t.title)).toEqual(["Nightly sweep"]);
  await show(false);
  await show(true);
  expect(reads).toHaveLength(1);
  await show(false);
  setSystemTime(new Date(start + 61_000));
  expect(reads).toHaveLength(1);
  await show(true);
  expect(reads).toHaveLength(2);
  expect(subscribed).toEqual([]);
  await act(async () => root.unmount());
});
