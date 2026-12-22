import { afterAll, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { useInboxStore } from "../../../store/inboxStore";
import { buildDecisionQueue } from "../../../hooks/useDecisionQueue";
import { pendingDecisionConvIds } from "../../../lib/decisionQueue";
import { QUEUE_SYNC } from "../../../hooks/useSyncSessionDecisions";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/conversation/c1" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const s = () => useInboxStore.getState() as any;
const ME = "u".repeat(32);
const suggestion = (id: string, extra: Record<string, unknown> = {}) => ({
  _id: id, conversation_id: "c1", session_id: "s1", user_id: ME, question: `Ask ${id}`, options: [], blocking: false, silent: true,
  status: "suggested", asked_user_ids: [], in_queue: false, created_at: 1, observer: { fingerprint: id, evidence: ["msg_a", "msg_b"], state: "open", at: 1 }, ...extra,
});

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });
beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Ada" },
    sessionDecisions: {
      sd1: suggestion("sd1"),
      sd2: suggestion("sd2", { observer: { fingerprint: "sd2", evidence: ["msg_c"], state: "dismissed", at: 1 } }),
      sd3: suggestion("sd3", { conversation_id: "c2" }),
    },
    pending: {},
  } as any);
});

test("the next queue answer removes cached suggestions", () => {
  s().syncTable("sessionDecisions", [], QUEUE_SYNC);
  expect(Object.keys(s().sessionDecisions)).toEqual([]);
});

test("never enters the queue or lifts the session as asking", () => {
  const decisions = s().sessionDecisions;
  expect(buildDecisionQueue(decisions, {}, {}, ME)).toEqual([]);
  expect(pendingDecisionConvIds(decisions, ME).size).toBe(0);
});
