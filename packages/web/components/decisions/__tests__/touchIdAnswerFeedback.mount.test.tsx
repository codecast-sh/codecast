// ct-112119: pressing an answer that asks for Touch ID (an access card's
// Approve on a Touch ID secret) must show at once that the press took, and
// when the check ends without an answer, say so on the page. Before the fix
// the option looked the same while Touch ID ran and after it was cancelled,
// the header kept reading "Waiting on you", and the person pressed again.
// Driven through the real useApproveGate / confirmPresence against a fake
// Convex client and a mocked navigator.credentials.
// Run: cd packages/web && bun test components/decisions/__tests__/touchIdAnswerFeedback.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { APPROVE_FOR_SESSION, DENY } from "@codecast/shared/contracts/secrets";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  sessionStorage: dom.window.sessionStorage,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  PublicKeyCredential: function PublicKeyCredential() {},
  IS_REACT_ACT_ENVIRONMENT: true,
});
(dom.window as any).PublicKeyCredential = (globalThis as any).PublicKeyCredential;

const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { DecisionAnswerControls } = await import("../DecisionAnswerControls");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const AUTH_OPTIONS = { challenge: "Y2hhbGxlbmdl", rpId: "codecast.sh", allowCredentials: [{ id: "AQIDBA", type: "public-key" }], userVerification: "required", timeout: 120000 };

// A Convex client whose actions answer from `answers` by function name; every call is counted.
function fakeClient(answers: Record<string, (args: any) => any>) {
  const calls: string[] = [];
  return {
    calls,
    action: async (ref: any, args: any) => {
      const name = getFunctionName(ref);
      calls.push(name);
      return answers[name]!(args);
    },
    watchQuery: () => ({ localQueryResult: () => undefined, onUpdate: () => () => {} }),
  };
}

// An Ask first read of a Touch ID secret: Approve asks for Touch ID, Deny answers at once.
const accessCard = (id: string) => ({
  _id: id,
  conversation_id: "c-1",
  session_id: "s-1",
  question: "Let this session read the deploy key?",
  category: "access",
  touch_id: true,
  kind: "single",
  status: "pending",
  blocking: true,
  options: [{ label: APPROVE_FOR_SESSION }, { label: DENY }],
  created_at: Date.now(),
}) as any;

async function mount(client: any, decisionId: string) {
  const answers: any[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(
    <ConvexProvider client={client}>
      <DecisionAnswerControls decision={accessCard(decisionId)} onAnswer={(a) => answers.push(a)} />
    </ConvexProvider>,
  ));
  const approve = () => container.querySelector('[data-option="0"]') as HTMLButtonElement;
  return { container, answers, approve, unmount: () => act(() => root.unmount()) };
}

const confirming = (el: HTMLElement) => el.getAttribute("aria-busy") === "true" || el.hasAttribute("data-confirming");

test("a press that asks for Touch ID marks the option as confirming at once, and a second press starts nothing more", async () => {
  // The Touch ID check never finishes while the test looks.
  const client = fakeClient({ "passkeys:presenceBegin": () => new Promise(() => {}) });
  const { answers, approve, unmount } = await mount(client, "d-confirming");
  expect(approve()).toBeTruthy();
  expect(confirming(approve())).toBe(false);

  await act(async () => { approve().click(); });
  // The page shows the press took before Touch ID or the server replies.
  expect(confirming(approve())).toBe(true);

  await act(async () => { approve().click(); });
  expect(client.calls.filter((n) => n === "passkeys:presenceBegin")).toHaveLength(1);
  expect(answers).toEqual([]);
  await unmount();
}, 30_000);

test("a Touch ID check that ends without an answer says on the page that the decision was not answered, and the option can be pressed again", async () => {
  const client = fakeClient({
    "passkeys:presenceBegin": () => ({ challenge_id: "ch-1", options: AUTH_OPTIONS, expires_at: Date.now() + 120_000, grant: "g" }),
    "passkeys:presenceFinish": () => ({ granted: true }),
  });
  // The person cancels the platform's Touch ID prompt.
  Object.defineProperty(dom.window.navigator, "credentials", {
    value: { get: () => Promise.reject(Object.assign(new Error("cancelled"), { name: "NotAllowedError" })), create: () => Promise.reject(new Error("no")) },
    configurable: true,
  });
  const { container, answers, approve, unmount } = await mount(client, "d-cancelled");

  await act(async () => { approve().click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  expect(client.calls).toContain("passkeys:presenceBegin");
  expect(answers).toEqual([]);
  // Never silent: the page says the decision was not answered.
  expect(container.textContent ?? "").toMatch(/not answered/i);
  // And the option is pressable again, no longer marked as confirming.
  expect(approve().disabled).toBe(false);
  expect(confirming(approve())).toBe(false);
  await unmount();
}, 30_000);
