import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";
import { usePendingDecisionItems } from "../useDecisionQueue";

// ct-103946. A session ran `cast flow run change`; the run's Fix step (a
// session spawned under it) posted the two choices as `cast decide` cards and
// told the parent so. The parent pinned "You: answer the two cards", and the
// person, reading the parent, found no card to press there: the parent docks
// only asks whose conversation_id is its own, so the pinned ask had no Open
// and they answered across five composer messages. The asks of a session
// started under this one must reach this one's dock. A flow's station nests
// under the run's log, not under the session that ran it: only the run row
// (spawner_conversation_id, its node's session) ties the two together.
// Run: bun test hooks/__tests__/childSessionAsksDock.mount.test.tsx

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ME = "u-me";
const PARENT = "jx79ywqparent";
const CHILD = "jx710fschild";
const RUN_LOG = "wflog";
const WORKER = "jx7worker";
const ask = (id: string, conversation_id: string, question: string, at: number) => ({
  _id: id, short_id: id, conversation_id, question, status: "pending", blocking: true,
  options: [{ label: "Yes", index: 0 }, { label: "No", index: 1 }], created_at: at, asked_user_ids: [ME],
});

let shown: string[] = [];
function Probe({ id }: { id: string }) {
  shown = usePendingDecisionItems(id).map((i) => i.question);
  return null;
}

let root: Root | null = null;
beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" },
    sessions: {
      [PARENT]: { _id: PARENT, user_id: ME, title: "Tool milestones buildout" },
      [RUN_LOG]: { _id: RUN_LOG, user_id: ME, title: "change", is_workflow_primary: true, workflow_run_id: "run1" },
      [CHILD]: { _id: CHILD, user_id: ME, title: "Fix · ct-103272", is_subagent: true, parent_conversation_id: RUN_LOG },
      [WORKER]: { _id: WORKER, user_id: ME, title: "worker", is_subagent: true, parent_conversation_id: PARENT },
    },
    workflowRuns: {
      run1: { _id: "run1", status: "failed", spawner_conversation_id: PARENT, primary_conversation_id: RUN_LOG,
        node_statuses: [{ node_id: "fix", status: "failed", session_id: "jx710fs", session: { _id: CHILD } }] },
    },
    sessionDecisions: {
      d1: ask("d1", CHILD, "How many bills should one link show?", 1),
      d2: ask("d2", CHILD, "Which Congress does a bare bill number belong to?", 2),
    },
  } as any);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

const render = async (id: string) => {
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
  await act(async () => root!.render(<Probe id={id} />));
};

test("the session that posted the cards docks them (control)", async () => {
  await render(CHILD);
  expect(shown).toEqual(["How many bills should one link show?", "Which Congress does a bare bill number belong to?"]);
});

test("the parent whose pin says 'answer the two cards' docks the open cards of its flow run's station", async () => {
  await render(PARENT);
  expect(shown).toEqual(["How many bills should one link show?", "Which Congress does a bare bill number belong to?"]);
});

test("a worker the session started docks in it too, and an unrelated session docks none of them", async () => {
  useInboxStore.setState({ sessionDecisions: { d3: ask("d3", WORKER, "Keep the cache?", 3) } } as any);
  await render(PARENT);
  expect(shown).toEqual(["Keep the cache?"]);
  await act(async () => root?.unmount());
  await render("jx7other");
  expect(shown).toEqual([]);
});
