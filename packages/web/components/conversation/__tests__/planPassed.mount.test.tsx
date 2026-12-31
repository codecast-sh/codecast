// A plan's buttons press a bare menu key (1, 3 or 4) in the session, so they may
// only be there while the plan is what the agent waits on. An older plan with no
// result (stopped, or answered in the terminal) kept them, and a press answered
// whatever the agent asked next, a permission request included.
// Run: bun test components/conversation/__tests__/planPassed.mount.test.tsx
import { afterAll, afterEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { ThemeContext } = await import("../../ThemeProvider");
const { useInboxStore } = await import("../../../store/inboxStore");
const { PlanModeBlock } = await import("../blocks/interactiveBlocks");
const { AssistantBlock } = await import("../blocks/turnBlocks");
const { buildTurnAggregates } = await import("../../../lib/turnAggregates");
const { LiveTailContext } = await import("../../../lib/conversationBlockContexts");
const { PermissionStackView } = await import("../../PermissionCard");

const CONV = "planpassed".padEnd(32, "0");
const plan = { id: "toolu_plan", name: "ExitPlanMode", input: JSON.stringify({ plan: "# Ship it\n\n1. Do it." }) };
const said = (id: string, call: { id: string; name: string; input: string }, timestamp: number) => ({ _id: id, message_uuid: id, role: "assistant", timestamp, tool_calls: [call] });
const planRow = said("m1", plan, 1);
const bashRow = said("m2", { id: "toolu_bash", name: "Bash", input: '{"command":"rm -rf dist"}' }, 2);

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; dom.window.document.body.innerHTML = ""; });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const hold = (rows: unknown[]) => act(() => { useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: rows } }) as any); });

/** The plan's card, and under it the permission request the session waits on when `asking`. */
function draw(style: "classic" | "modern", asking: boolean, liveTail = true) {
  const sent: string[] = [];
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  const noop = () => {};
  act(() => root!.render(
    <ConvexProvider client={offlineConvexClient()}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: noop, visualStyle: style, setVisualStyle: noop }}>
          <LiveTailContext.Provider value={liveTail}><div data-plan><PlanModeBlock tool={plan} conversationId={CONV} messageId="m1" onSendMessage={(c) => sent.push(c)} /></div></LiveTailContext.Provider>
          {asking && <PermissionStackView pending={[{ _id: "p1", tool_name: "Bash", arguments_preview: "rm -rf dist", status: "pending" as const }]} inflight={new Set<string>()} onApprove={noop} onDeny={noop} onApproveAll={noop} onDenyAll={noop} />}
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  ));
  const answers = () => [...host.querySelectorAll("[data-plan] button")].filter((b) => /^(Start|Request changes)/.test(b.textContent?.trim() ?? "")) as HTMLButtonElement[];
  return { host, sent, answers };
}

for (const style of ["classic", "modern"] as const) {
  test(`${style}: a plan followed by a permission request offers no answers`, () => {
    hold([planRow, bashRow]);
    const { host, answers } = draw(style, true);
    expect(answers()).toHaveLength(0);
    // The request itself can still be answered.
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toContain("Approve");
  });

  test(`${style}: the plan the agent waits on keeps its answers, and loses them when the agent goes on`, () => {
    hold([planRow]);
    const { sent, answers } = draw(style, false);
    expect(answers()).toHaveLength(3);
    // What a person writes meanwhile does not pass the plan by.
    hold([planRow, { _id: "u1", role: "user", timestamp: 2, content: "hm" }]);
    expect(answers()).toHaveLength(3);
    hold([planRow, bashRow]);
    expect(answers()).toHaveLength(0);
    hold([planRow]);
    act(() => answers()[0].click());
    expect(JSON.parse(sent[0]).keys).toEqual(["1"]);
  });

  test(`${style}: a plan outside the loaded end of the transcript offers none`, () => {
    hold([bashRow]);
    expect(draw(style, false).answers()).toHaveLength(0);
  });

  test(`${style}: off the live tail a plan the store still ends on offers none`, () => {
    hold([planRow]);
    expect(draw(style, false, false).answers()).toHaveLength(0);
  });
  test(`${style}: a plan with no text to read offers only Request changes`, () => {
    for (const input of ["{", JSON.stringify({ plan: " " }), "{}"]) {
      const blank = { ...planRow, tool_calls: [{ ...plan, input }] };
      hold([blank]);
      const host = dom.window.document.createElement("div");
      dom.window.document.body.appendChild(host);
      const sent: string[] = [];
      const noop = () => {};
      act(() => { root = createRoot(host); root.render(
        <ConvexProvider client={offlineConvexClient()}>
          <MemoryRouter>
            <ThemeContext.Provider value={{ theme: "light", toggleTheme: noop, visualStyle: style, setVisualStyle: noop }}>
              <LiveTailContext.Provider value><PlanModeBlock tool={{ ...plan, input }} conversationId={CONV} messageId="m1" onSendMessage={(c) => sent.push(c)} /></LiveTailContext.Provider>
            </ThemeContext.Provider>
          </MemoryRouter>
        </ConvexProvider>,
      ); });
      const labels = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim().replace(/\s*[·(].*$/, ""));
      expect(labels).toEqual(["Request changes"]);
      act(() => (host.querySelector("button") as HTMLButtonElement).click());
      expect(JSON.parse(sent[0]).keys).toEqual(["4"]);
      act(() => root!.unmount());
      root = undefined;
      host.remove();
    }
  });
}

// The condensed feed folds a turn's tools into the row of its last words. A
// waiting plan went with them, so nothing on screen said the agent had stopped.
test("condensed: a waiting plan stays out of the fold, with its answers on it", () => {
  const talk = { ...said("m0", { id: "toolu_ls", name: "Bash", input: '{"command":"ls"}' }, 0), content: "Here is my plan." };
  const enter = said("m0b", { id: "toolu_enter", name: "EnterPlanMode", input: "{}" }, 0);
  const rows = [talk, enter, planRow] as any[];
  hold(rows);
  const turns = buildTurnAggregates({ timeline: rows.map((data) => ({ type: "message", data })) as any, messages: rows, userKindOf: () => undefined, messageAuthors: new Map(), hasMoreBelow: false, passedHeadOf: new Map() });
  expect([...turns.absorbed]).toEqual(["m0b"]);
  expect(turns.receiptOf.get("m0")!.flatMap((e) => e.tools.map((t) => t.name))).toEqual(["Bash", "EnterPlanMode"]);

  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
  const noop = () => {};
  act(() => root!.render(
    <ConvexProvider client={offlineConvexClient()}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: noop, visualStyle: "modern", setVisualStyle: noop }}>
          <LiveTailContext.Provider value={true}>
            <AssistantBlock content="" timestamp={1} messageId="m1" conversationId={CONV} toolCalls={[plan]} density="condensed" onSendInlineMessage={noop} />
          </LiveTailContext.Provider>
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  ));
  expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(expect.arrayContaining(["Start, clear context", "Start, keep context", "Request changes"]));
});
