// ct-112119: pressing an answer that asks for a passkey (an access card's
// Approve on a passkey secret) must show at once that the press took, and
// when the check ends without an answer, say so on the page. Before the fix
// the option looked the same while the passkey check ran and after it was cancelled,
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

// An Ask first read of a passkey secret: Approve asks for a passkey, Deny answers at once.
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
  // The decision page moves the same mounted controls from one decision to the next (its pager), so `show` rerenders in place.
  const show = (id: string) => act(() => root.render(
    <ConvexProvider client={client}>
      <DecisionAnswerControls decision={accessCard(id)} onAnswer={(a) => answers.push({ ...a, id })} />
    </ConvexProvider>,
  ));
  await show(decisionId);
  const approve = () => container.querySelector('[data-option="0"]') as HTMLButtonElement;
  return { container, answers, approve, show, unmount: () => act(() => root.unmount()) };
}

function cancelTouchId() {
  Object.defineProperty(dom.window.navigator, "credentials", {
    value: { get: () => Promise.reject(Object.assign(new Error("cancelled"), { name: "NotAllowedError" })), create: () => Promise.reject(new Error("no")) },
    configurable: true,
  });
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

const confirming = (el: HTMLElement) => el.getAttribute("aria-busy") === "true" || el.hasAttribute("data-confirming");

test("a press that asks for a passkey marks the option as confirming at once, and a second press starts nothing more", async () => {
  // The passkey check never finishes while the test looks.
  const client = fakeClient({ "passkeys:presenceBegin": () => new Promise(() => {}) });
  const { answers, approve, unmount } = await mount(client, "d-confirming");
  expect(approve()).toBeTruthy();
  expect(confirming(approve())).toBe(false);

  await act(async () => { approve().click(); });
  // The page shows the press took before the passkey check or the server replies.
  expect(confirming(approve())).toBe(true);

  await act(async () => { approve().click(); });
  expect(client.calls.filter((n) => n === "passkeys:presenceBegin")).toHaveLength(1);
  expect(answers).toEqual([]);
  await unmount();
}, 30_000);

test("a passkey check that ends without an answer says on the page that the decision was not answered, and the option can be pressed again", async () => {
  const client = fakeClient({
    "passkeys:presenceBegin": () => ({ challenge_id: "ch-1", options: AUTH_OPTIONS, expires_at: Date.now() + 120_000, grant: "g" }),
    "passkeys:presenceFinish": () => ({ granted: true }),
  });
  // The person cancels the platform's passkey prompt.
  cancelTouchId();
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

test("what a passkey press shows belongs to the decision it was pressed on: the next decision in the same controls shows none of it and starts its own check", async () => {
  const begun: string[] = [];
  let release: (v: any) => void = () => {};
  const client = fakeClient({
    "passkeys:presenceBegin": (args: any) => {
      begun.push(args.target);
      // A's check is held open; B's is cancelled.
      if (args.target === "d-a") return new Promise((r) => { release = r; });
      return { challenge_id: "ch-b", options: AUTH_OPTIONS, expires_at: Date.now() + 120_000, grant: "g" };
    },
    "passkeys:presenceFinish": () => ({ granted: true }),
  });
  cancelTouchId();
  const { container, answers, approve, show, unmount } = await mount(client, "d-a");

  // A's check is running when the person moves on to B.
  await act(async () => { approve().click(); });
  expect(confirming(approve())).toBe(true);
  await show("d-b");
  expect(confirming(approve())).toBe(false);
  expect(container.textContent ?? "").not.toMatch(/not answered/i);

  // A press on B starts B's own check rather than joining A's, and its cancel is said on B.
  await act(async () => { approve().click(); });
  await settle();
  expect(begun).toEqual(["d-a", "d-b"]);
  expect(container.textContent ?? "").toMatch(/not answered/i);

  // Back on A, B's cancel is not said there.
  await show("d-a");
  expect(container.textContent ?? "").not.toMatch(/not answered/i);
  release(null);
  await settle();
  expect(answers).toEqual([]);
  await unmount();
}, 30_000);
