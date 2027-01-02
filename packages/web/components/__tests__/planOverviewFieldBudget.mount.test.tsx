// "Comment on the plan" is a typing box. It watches its note through a short mark, never its text: a subscription that holds
// the body makes every store write compare it character by character (store/__tests__/storeWriteBudget). A long comment
// stays cheap, a write that touches nothing of the note re-renders nothing, and a text that arrives from another device
// still comes into the box.
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { act, Profiler } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { PlanOverviewField } = await import("../PlanOverviewField");
const { overviewNoteId } = await import("../../lib/planReviewNotes");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY = "doc:jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const id = overviewNoteId(PLAN, 2);
const LONG = "word ".repeat(40_000);

function snapshots(root: any): unknown[] {
  const out: unknown[] = [];
  const stack = [root.current];
  while (stack.length) {
    const f = stack.pop();
    let h = f.memoizedState;
    while (f.tag === 0 && h && typeof h === "object" && "next" in h) {
      if (h.queue && typeof h.queue.getSnapshot === "function") out.push(h.memoizedState);
      h = h.next;
    }
    for (let c = f.child; c; c = c.sibling) stack.push(c);
  }
  return out;
}

test("a long comment is watched through a short mark, a write elsewhere re-renders nothing and another device's text arrives", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [{ id, messageId: KEY, blockIndex: -1, quote: "", body: LONG, createdAt: 1, updatedAt: 1 }] } } as any);
  let commits = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const flush = { current: null as (() => void) | null };
  await act(async () => { root.render(<Profiler id="f" onRender={() => { commits++; }}><PlanOverviewField planId={PLAN} round={2} reviewKey={KEY} flush={flush} /></Profiler>); });
  const key = Object.keys(host).find((k) => k.startsWith("__reactContainer"))!;
  const fiberRoot = (host as any)[key].stateNode;
  const strings = snapshots(fiberRoot).filter((v): v is string => typeof v === "string");
  expect(strings.length).toBeGreaterThan(0);
  expect(strings.every((s) => s.length <= 1024)).toBe(true);
  expect(host.querySelector("textarea")!.value).toBe(LONG);

  commits = 0;
  await act(async () => { useInboxStore.setState({ __probe: 1, reviewComments: { ...useInboxStore.getState().reviewComments, "doc:other": [] } } as any); });
  expect(commits).toBe(0);

  await act(async () => { useInboxStore.setState({ reviewComments: { [KEY]: [{ id, messageId: KEY, blockIndex: -1, quote: "", body: "from the other device", createdAt: 1, updatedAt: 9, rev: 2 }] } } as any); });
  expect(host.querySelector("textarea")!.value).toBe("from the other device");
  await act(async () => root.unmount());
});
