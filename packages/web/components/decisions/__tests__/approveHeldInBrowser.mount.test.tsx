// ct-106605: in the desktop app, Approve on a decision whose Approve runs a
// command hands Touch ID to /confirm in the system browser and waits. While
// it waits, the decision's own card must say so (waiting on the browser, with
// a way to open it again and to cancel), and must still say so when the
// person moves to another decision and comes back. On the replay (rp-36109)
// the card looked exactly like an unanswered one, only a corner toast knew,
// and the person moved on believing they had approved.
// Run: cd packages/web && bun test components/decisions/__tests__/approveHeldInBrowser.mount.test.tsx
import { afterAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { ConvexProvider } from "convex/react";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { RUN_OPTIONS } from "@codecast/shared/contracts/commandRun";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const opened: string[] = [];
(dom.window as any).open = (url: string) => void opened.push(url);
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
// The desktop app: no platform passkeys, so Touch ID goes through the system browser.
Object.defineProperty(dom.window.navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh) Codecast/1.1.138 Chrome/140.0 Electron/44.0.0 Safari/537.36", configurable: true });

const { createRoot } = await import("react-dom/client");
const { DecisionAnswerControls } = await import("../DecisionAnswerControls");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// A Convex client whose presence challenge stays pending: the person has not finished in the browser yet.
function pendingClient() {
  const calls: string[] = [];
  const expires_at = Date.now() + 120_000;
  return {
    calls,
    action: async (ref: any) => {
      const name = getFunctionName(ref);
      calls.push(name);
      if (name === "passkeys:presenceBegin") return { challenge_id: "ch-run", options: {}, expires_at, grant: "ch-run.g" };
      throw new Error(`unexpected ${name}`);
    },
    watchQuery: () => ({
      localQueryResult: () => ({ purpose: "presence", status: "pending", action: "approve", expires_at }),
      onUpdate: () => () => {},
    }),
  };
}

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  return { container, unmount: () => act(() => root.unmount()) };
}

// sd-5628's shape: a blocking ask whose Approve runs `cast gh pr merge`.
const decision: any = {
  _id: "d-sd5628",
  kind: "single",
  status: "pending",
  blocking: true,
  category: "production",
  question: "Merge the pull request?",
  run: { argv: ["gh", "pr", "merge", "42"], state: "waiting" },
  options: RUN_OPTIONS,
};

const rows = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-option]")) as HTMLButtonElement[];
const buttons = (c: HTMLElement, re: RegExp) => Array.from(c.querySelectorAll("button")).filter((b) => re.test(b.textContent ?? "") || re.test(b.getAttribute("aria-label") ?? ""));

describe("Approve held on a browser Touch ID step in the desktop app", () => {
  test("the card itself shows the press is waiting on the browser, with Open again and Cancel, and still does after moving away and back", async () => {
    const client = pendingClient();
    const answers: any[] = [];
    const card = () => (
      <ConvexProvider client={client as any}>
        <DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} size="full" />
      </ConvexProvider>
    );
    const first = await mount(card());
    const before = first.container.textContent ?? "";
    expect(/browser/i.test(before)).toBe(false);

    const [approve] = rows(first.container);
    await act(async () => { approve.click(); await new Promise((r) => setTimeout(r, 10)); });
    // The press really is held on the browser step (the cause's precondition), and nothing was answered.
    expect(client.calls).toEqual(["passkeys:presenceBegin"]);
    expect(opened.at(-1)).toBe("https://codecast.sh/confirm?c=ch-run");
    expect(answers).toEqual([]);

    // The miss: the card reads exactly as before the press.
    const held = first.container.textContent ?? "";
    expect(held).not.toBe(before);
    expect(held).toMatch(/browser/i);
    expect(buttons(first.container, /open/i).length).toBeGreaterThan(0);
    expect(buttons(first.container, /cancel/i).length).toBeGreaterThan(0);

    // 19s later the person moved to the next decision; coming back, the card still says it is held.
    first.unmount();
    const again = await mount(card());
    expect(again.container.textContent ?? "").toMatch(/browser/i);
    again.unmount();
  }, 30_000);

  // A client whose challenge the test moves: grant it, or let it lapse.
  function drivenClient(ttl = 120_000) {
    const expires_at = Date.now() + ttl;
    let status = "pending";
    const listeners = new Set<() => void>();
    return {
      set(next: string) { status = next; listeners.forEach((l) => l()); },
      action: async (ref: any) => {
        const name = getFunctionName(ref);
        if (name === "passkeys:presenceBegin") return { challenge_id: "ch-x", options: {}, expires_at, grant: "ch-x.g" };
        throw new Error(`unexpected ${name}`);
      },
      watchQuery: () => ({
        localQueryResult: () => ({ purpose: "presence", status, action: "approve", expires_at }),
        onUpdate: (l: () => void) => { listeners.add(l); return () => listeners.delete(l); },
      }),
    };
  }
  const press = async (c: HTMLElement) => { await act(async () => { rows(c)[0].click(); await new Promise((r) => setTimeout(r, 10)); }); };

  test("granting in the browser after leaving the decision records the Approve with no further press, and the card stops saying it is held", async () => {
    const client = drivenClient();
    const answers: any[] = [];
    const d = { ...decision, _id: "d-grant" };
    const card = () => <ConvexProvider client={client as any}><DecisionAnswerControls decision={d} onAnswer={(a) => answers.push(a)} size="full" /></ConvexProvider>;
    const first = await mount(card());
    await press(first.container);
    first.unmount();
    expect(answers).toEqual([]);
    await act(async () => { client.set("granted"); await new Promise((r) => setTimeout(r, 10)); });
    expect(answers).toEqual([{ index: 0, presence: "ch-x.g" }]);
    const again = await mount(card());
    expect(again.container.textContent ?? "").not.toMatch(/browser|did not go through/i);
    again.unmount();
  });

  test("Cancel on the card stops the wait and says the Approve did not go through; one press starts it again", async () => {
    const client = drivenClient();
    const answers: any[] = [];
    const d = { ...decision, _id: "d-cancel" };
    const view = await mount(<ConvexProvider client={client as any}><DecisionAnswerControls decision={d} onAnswer={(a) => answers.push(a)} size="full" /></ConvexProvider>);
    await press(view.container);
    await act(async () => { buttons(view.container, /^cancel$/i)[0].click(); await new Promise((r) => setTimeout(r, 10)); });
    expect(answers).toEqual([]);
    expect(view.container.textContent ?? "").toMatch(/did not go through/i);
    await press(view.container);
    expect(view.container.textContent ?? "").toMatch(/waiting on Touch ID in your browser/i);
    await act(async () => { client.set("granted"); await new Promise((r) => setTimeout(r, 10)); });
    expect(answers).toEqual([{ index: 0, presence: "ch-x.g" }]);
    view.unmount();
  });

  test("an expired browser confirmation says the Approve did not go through, and answers nothing", async () => {
    const client = drivenClient(30);
    const answers: any[] = [];
    const d = { ...decision, _id: "d-expire" };
    const view = await mount(<ConvexProvider client={client as any}><DecisionAnswerControls decision={d} onAnswer={(a) => answers.push(a)} size="full" /></ConvexProvider>);
    await press(view.container);
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(answers).toEqual([]);
    expect(view.container.textContent ?? "").toMatch(/did not go through: The confirmation expired/i);
    view.unmount();
  });
});
