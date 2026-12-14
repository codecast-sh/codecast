// ct-111060: in the desktop app, Yes on a decision that runs a command hands
// Touch ID to /confirm in the system browser. While that confirmation is
// pending, the decision card itself says so: the pressed option reads
// "Confirm in your browser" and carries its own Open again. A toast alone is
// not enough (a person pressed Yes twice, then gave up and typed an answer).
// Run: cd packages/web && bun test components/decisions/__tests__/presenceWait.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { RUN_OPTION } from "@codecast/shared/contracts/commandRun";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const opened: string[] = [];
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
(dom.window as any).open = (url: string) => void opened.push(url);
// The desktop shell: Electron's own token in the user agent (lib/desktop isDesktopShell).
Object.defineProperty(dom.window.navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh) Codecast/1.1.200 Chrome/140.0 Electron/44.0.0 Safari/537.36", configurable: true });

const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { DecisionAnswerControls } = await import("../DecisionAnswerControls");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// A Convex client whose presenceBegin hands out a challenge and whose challenge watch stays pending.
function fakeClient() {
  const calls: string[] = [];
  return {
    calls,
    action: async (ref: any) => {
      const name = getFunctionName(ref);
      calls.push(name);
      if (name === "passkeys:presenceBegin") return { challenge_id: "ch-1", options: {}, expires_at: Date.now() + 120_000, grant: "g" };
      throw new Error(`unexpected ${name}`);
    },
    watchQuery: () => ({
      localQueryResult: () => ({ purpose: "presence", status: "pending", action: "approve", expires_at: Date.now() + 120_000 }),
      onUpdate: () => () => {},
    }),
  };
}

test("desktop: while Yes waits on the browser's Touch ID, the card itself shows the wait with Open again", async () => {
  const client = fakeClient();
  const answers: any[] = [];
  const decision: any = {
    _id: "d-run",
    question: "Start an agent on this?",
    options: [{ label: RUN_OPTION }, { label: "Decline" }],
    kind: "single",
    status: "pending",
    blocking: true,
    run: { argv: ["spawn", "--", "go"], state: "waiting" },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={client as any}><DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} /></ConvexProvider>));

  const yes = container.querySelector('[data-option="0"]') as HTMLElement;
  expect(yes.textContent).toContain("Yes");
  await act(async () => {
    yes.click();
    await new Promise((r) => setTimeout(r, 10));
  });

  // The press reached the browser hand-off and is waiting on it; nothing answered yet.
  expect(client.calls).toEqual(["passkeys:presenceBegin"]);
  expect(opened).toEqual(["https://codecast.sh/confirm?c=ch-1"]);
  expect(answers).toEqual([]);

  // The card, not only a toast, says the answer is waiting on the browser.
  expect(container.textContent).toContain("Confirm in your browser");
  const again = Array.from(container.querySelectorAll("button")).find((b) => /Open again/.test(b.textContent ?? ""));
  expect(again).toBeDefined();

  await act(() => root.unmount());
}, 30_000);

// A client whose challenge status the test moves: pending until `set` says otherwise.
function steerableClient(challengeId: string) {
  const calls: string[] = [];
  let status = "pending";
  const listeners = new Set<() => void>();
  return {
    calls,
    set(next: string) {
      status = next;
      for (const l of listeners) l();
    },
    action: async (ref: any) => {
      const name = getFunctionName(ref);
      calls.push(name);
      if (name === "passkeys:presenceBegin") return { challenge_id: challengeId, options: {}, expires_at: Date.now() + 120_000, grant: `grant-${challengeId}` };
      throw new Error(`unexpected ${name}`);
    },
    watchQuery: () => ({
      localQueryResult: () => ({ purpose: "presence", status, action: "approve", expires_at: Date.now() + 120_000 }),
      onUpdate: (l: () => void) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
    }),
  };
}

const runDecision = (id: string): any => ({
  _id: id,
  question: "Start an agent on this?",
  options: [{ label: RUN_OPTION }, { label: "Decline" }],
  kind: "single",
  status: "pending",
  blocking: true,
  run: { argv: ["spawn", "--", "go"], state: "waiting" },
});

async function mount(client: any, decision: any) {
  const answers: any[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={client}><DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} onDismiss={() => answers.push({ dismiss: true })} /></ConvexProvider>));
  const press = async (el: Element | undefined | null) => {
    await act(async () => {
      (el as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 10));
    });
  };
  const button = (re: RegExp) => Array.from(container.querySelectorAll("button")).find((b) => re.test(b.textContent ?? ""));
  return { answers, container, root, press, button, yes: () => container.querySelector('[data-option="0"]') };
}

test("a second press joins the open confirmation, and Open again reopens the same page", async () => {
  opened.length = 0;
  const client = steerableClient("ch-join");
  const m = await mount(client, runDecision("d-join"));
  await m.press(m.yes());
  await m.press(m.yes());
  expect(client.calls).toEqual(["passkeys:presenceBegin"]);
  await m.press(m.button(/Open again/));
  expect(opened).toEqual(["https://codecast.sh/confirm?c=ch-join", "https://codecast.sh/confirm?c=ch-join"]);
  expect(client.calls).toEqual(["passkeys:presenceBegin"]);
  await m.press(m.button(/^Cancel$/));
  await act(() => m.root.unmount());
}, 30_000);

test("granted: the decision is answered once with Yes and the wait clears", async () => {
  const client = steerableClient("ch-grant");
  const m = await mount(client, runDecision("d-grant"));
  await m.press(m.yes());
  expect(m.container.textContent).toContain("Confirm in your browser");
  await act(async () => {
    client.set("granted");
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(m.answers).toEqual([{ index: 0, presence: "grant-ch-grant" }]);
  expect(m.container.textContent).not.toContain("Confirm in your browser");
  await act(() => m.root.unmount());
}, 30_000);

test("expired or cancelled from the card: nothing is answered, the wait clears, and every option answers again", async () => {
  for (const [id, end] of [["d-exp", "expired"], ["d-cancel", "card"]] as const) {
    const client = steerableClient(`ch-${id}`);
    const m = await mount(client, runDecision(id));
    await m.press(m.yes());
    expect(m.container.querySelector("[data-presence-wait]")).not.toBeNull();
    if (end === "expired") {
      await act(async () => {
        client.set("expired");
        await new Promise((r) => setTimeout(r, 10));
      });
    } else await m.press(m.button(/^Cancel$/));
    expect(m.answers).toEqual([]);
    expect(m.container.querySelector("[data-presence-wait]")).toBeNull();
    await m.press(m.container.querySelector('[data-option="1"]'));
    expect(m.answers).toEqual([{ index: 1, presence: undefined }]);
    await act(() => m.root.unmount());
  }
}, 30_000);

test("answering in words while it waits stops the wait: a later grant sends no second answer", async () => {
  const client = steerableClient("ch-text");
  const m = await mount(client, runDecision("d-text"));
  await m.press(m.yes());
  await m.press(m.button(/answer in your own words/));
  const box = m.container.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(box, "Start it tomorrow instead");
    box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await m.press(m.button(/send/));
  expect(m.answers).toEqual([{ text: "Start it tomorrow instead" }]);
  expect(m.container.querySelector("[data-presence-wait]")).toBeNull();
  await act(async () => {
    client.set("granted");
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(m.answers).toEqual([{ text: "Start it tomorrow instead" }]);
  await act(() => m.root.unmount());
}, 30_000);

test("two cards for one decision both show the wait, and a card that remounts keeps it", async () => {
  const client = steerableClient("ch-two");
  const decision = runDecision("d-two");
  const a = await mount(client, decision);
  const b = await mount(client, decision);
  await a.press(a.yes());
  expect(b.container.querySelector("[data-presence-waiting]")).not.toBeNull();
  await act(() => b.root.unmount());
  const c = await mount(client, decision);
  expect(c.container.querySelector("[data-presence-wait]")).not.toBeNull();
  await c.press(c.button(/^Cancel$/));
  expect(a.container.querySelector("[data-presence-wait]")).toBeNull();
  await act(() => a.root.unmount());
  await act(() => c.root.unmount());
}, 30_000);
