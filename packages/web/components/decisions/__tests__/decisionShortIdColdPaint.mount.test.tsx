// ct-102726: a decision link opened cold showed its loader for seconds. A
// link names the decision by short id (/decisions/sd-5096), and the store can
// already hold that decision's row (the queue, hydrated from the cache) before
// the page's own getWithDoc read answers. The page must paint the question
// from that row at once; the loader is only honest when the store has no copy.
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-5096" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The page's own read has not answered yet: a cold load on a slow connection.
const realQuery = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: () => ({ data: undefined, error: undefined }) }));

const { useInboxStore } = await import("../../../store/inboxStore");
const { useDecisionPage } = await import("../DecisionAnswering");
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const ROW = {
  _id: "k17decisionsd5096000000000000000",
  short_id: "sd-5096",
  conversation_id: "jx71cz6q70spb5ggbzwcp9g0k58jg7g6",
  question: "Which broker prompt should ship?",
  options: [{ label: "A" }, { label: "B" }],
  status: "pending",
  created_at: 1,
};

function Probe({ id, out }: { id: string; out: { decision: unknown } }) {
  const page = useDecisionPage(id);
  out.decision = page.decision;
  return null;
}

async function pageFor(id: string) {
  const out: { decision: unknown } = { decision: undefined };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<Probe id={id} out={out} />));
  await act(async () => root.unmount());
  container.remove();
  return out.decision as { question?: string } | null;
}

test("a short-id link paints the decision from the row the store already holds", async () => {
  useInboxStore.setState({ sessionDecisions: { [ROW._id]: ROW }, decisionDetails: {} } as any);
  // The same row opened by its Convex id paints (the store answers by key)...
  expect((await pageFor(ROW._id))?.question).toBe(ROW.question);
  // ...and by the short id a shared link carries, it must paint too, not wait on the server.
  expect((await pageFor("sd-5096"))?.question).toBe(ROW.question);
});
