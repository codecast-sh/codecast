// What a window holds open for its triggers: the changed-rows query from a
// cursor, never a live query of the whole roster (7.7 MB on a busy account,
// sent again on every run of every trigger).
import "fake-indexeddb/auto";
import { afterAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const T = 1_798_686_000_000; // a round ten minutes
const MIN = 60_000;
const id = (n: number) => `rx7${String(n).padStart(29, "0")}`;
const row = (n: number, touched_at: number, status = "scheduled") => ({ _id: id(n), user_id: "u1", status, title: `t${n}`, created_at: n, touched_at });

const React = await import("react");
const { getFunctionName } = await import("convex/server");
const authReal = { ...(await import("@convex-dev/auth/react")) };
mock.module("@convex-dev/auth/react", () => ({ ...authReal, useAuthToken: () => "test-reader" }));
const convexReal = { ...(await import("convex/react")) };
const client = { url: "https://convex.test", query: async () => null };
mock.module("convex/react", () => ({ ...convexReal, useConvex: () => client, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));
const reads: string[] = [];
const httpReal = { ...(await import("../../lib/httpQuery")) };
mock.module("../../lib/httpQuery", () => ({ ...httpReal, httpQuery: async (fn: any) => { reads.push(getFunctionName(fn)); return [row(1, T + 3 * MIN), row(2, T)]; } }));
const held: string[] = [];
let answer: any;
const queryReal = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({ ...queryReal, useQueryNoThrow: (fn: any, args: any) => {
  if (args === "skip") return { data: undefined };
  const key = `${getFunctionName(fn)} ${JSON.stringify(args)}`;
  if (!held.includes(key)) held.push(key);
  return { data: answer };
} }));

const { useSyncTriggers } = await import("../useSyncTriggers");
const { useInboxStore } = await import("../../store/inboxStore");
const { createRoot } = await import("react-dom/client");
const { act } = React;
const ready: boolean[] = [];
function Surface() { ready.push(useSyncTriggers().ready); return null; }

test("several surfaces read the roster once, then follow changes from a cursor that advances", async () => {
  useInboxStore.setState({ agentTasks: {}, pending: {} } as any);
  const root = createRoot(document.getElementById("root")!);
  const draw = () => act(async () => {
    root.render(React.createElement(React.Fragment, null, React.createElement(Surface, { key: "a" }), React.createElement(Surface, { key: "b" })));
    await new Promise((r) => setTimeout(r, 5));
  });
  await draw();
  expect(ready[0]).toBe(false);
  expect(reads).toEqual(["agentTasks:webList"]);
  expect(held).toEqual([`triggerFeed:webListChanged {"since":${T}}`]);

  answer = { rows: [row(1, T + 14 * MIN, "running")], departed: [] };
  await draw();
  expect((useInboxStore.getState() as any).agentTasks[id(1)].status).toBe("running");
  expect((useInboxStore.getState() as any).agentTasks[id(2)].status).toBe("scheduled");
  expect(held.at(-1)).toBe(`triggerFeed:webListChanged {"since":${T + 10 * MIN}}`);
  expect(reads).toHaveLength(1);
  expect(ready.at(-1)).toBe(true);
  await act(async () => root.unmount());
});
