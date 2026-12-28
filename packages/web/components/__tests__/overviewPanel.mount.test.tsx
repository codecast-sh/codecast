import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// Every sentence of the overview opens the message it rests on, a picture opens its own message, and a click with a
// modifier is left to the browser. Run: bun test components/__tests__/overviewPanel.mount.test.tsx

const { OverviewPanel } = await import("../overview/OverviewPanel");
const { overviewView } = await import("../../lib/overviewView");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("a sentence and a picture each open their own message", async () => {
  const at = (n: number) => ({ message_id: `m${n}`, at: n });
  const step = { ask: "Add a mute button", asked: { ...at(1), from: "person" as const }, story: [{ ...at(2), text: "It was built." }, { ...at(3), text: "It is live." }], outcome: "It was built. It is live.", shown: at(3), end: "done" as const, image: "https://example.com/a.png", pictured: at(2) };
  const view = overviewView({ row: { status: "ready", covered_at: 9, narrative: { goal: "A mute button.", steps: [step], left: [{ ...at(4), text: "Tell the team." }], headline: "It is live.", detail: "", needs: "", now: at(3) } }, workState: "done", newAsks: [], waiting: 0 });
  const opened: string[] = [];
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<OverviewPanel conversationId="c1" view={view} first={{ asks: [], between: 0, line: "" }} updating={false} who={{ nameOf: () => undefined }} onJump={(id) => opened.push(id)} />);
  });
  const lines = [...container.querySelectorAll("a")] as any[];
  expect(lines.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["It was built.", "/conversation/c1#msg-m2"], ["It is live.", "/conversation/c1#msg-m3"], ["Tell the team.", "/conversation/c1#msg-m4"]]);
  const click = async (el: any, init = {}) => {
    const e = new (w as any).MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
    await act(async () => { el.dispatchEvent(e); });
    return e.defaultPrevented;
  };
  expect(await click(lines[1])).toBe(true);
  await click(container.querySelector(".cc-overview-image"));
  expect(opened).toEqual(["m3", "m2"]);
  expect(await click(lines[0], { metaKey: true })).toBe(false);
  expect(opened).toHaveLength(2);
  await act(async () => { root.unmount(); });
});
