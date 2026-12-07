// ct-106824: a decision reference (`sd-N`) in a document read as its bare id
// for 10+ seconds before its question appeared. The reference seeds from the
// store only once, at mount, and only from the viewer's decision queue; a
// decision the server has already answered for is never kept where the next
// reference can paint it, and one that lands in the store after the
// reference mounted is never picked up. These mount the real resolver over a
// server that answers once and then goes quiet (a busy socket).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const DECISION = {
  _id: "k57decisionconvexid0000000000000",
  short_id: "sd-3784",
  question: "Retire the stale deploy check?",
  status: "answered",
  created_at: 1,
};
// Whether the server answers sessionDecisions.get right now; false is a
// subscription still queued behind a busy socket.
let serverAnswers = false;
const convexReact = await import("convex/react");
const { getFunctionName } = await import("convex/server");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: (queries: Record<string, { query: any; args: any }>) =>
    Object.fromEntries(
      Object.entries(queries)
        .filter(([, q]) => serverAnswers && getFunctionName(q.query) === "sessionDecisions:get")
        .map(([k]) => [k, DECISION]),
    ),
  useMutation: () => async () => {},
}));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useEntityResolution } = await import("../entityDisplay");
const { flushSyncPublishes } = await import("../../store/syncTransaction");

const before = useInboxStore.getState();
afterAll(() => {
  useInboxStore.setState(before, true);
  closeDomWindow(dom);
  restoreGlobals();
});
beforeEach(() => {
  serverAnswers = false;
  useInboxStore.setState({ sessionDecisions: {}, decisionRefs: {} } as any);
});

function Probe({ id, labels }: { id: string; labels: string[] }) {
  const r = useEntityResolution(id);
  labels.push(r.label);
  return <span>{r.label}</span>;
}

async function mount(id: string) {
  const labels: string[] = [];
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(<Probe id={id} labels={labels} />); });
  return { labels, container, root };
}

test("a decision the server answered once paints its question on the next reference's first render", async () => {
  serverAnswers = true;
  const first = await mount("sd-3784");
  expect(first.container.textContent).toBe(DECISION.question);
  await act(async () => { first.root.unmount(); });

  // The same decision cited again (another paragraph, a reopened document)
  // while its subscription is still queued.
  serverAnswers = false;
  const second = await mount("sd-3784");
  expect(second.labels[0]).toBe(DECISION.question);
  await act(async () => { second.root.unmount(); });
});

test("a reference mounted before its decision reaches the store fills in when it lands, without the server", async () => {
  const ref = await mount("sd-3784");
  expect(ref.container.textContent).toBe("sd-3784");

  await act(async () => {
    useInboxStore.getState().syncTable("sessionDecisions" as any, [DECISION] as any);
    // A sync write is folded into the next publish (store/syncTransaction).
    flushSyncPublishes();
  });
  expect(useInboxStore.getState().sessionDecisions?.[DECISION._id]?.question).toBe(DECISION.question);
  expect(ref.container.textContent).toBe(DECISION.question);
  await act(async () => { ref.root.unmount(); });
});
