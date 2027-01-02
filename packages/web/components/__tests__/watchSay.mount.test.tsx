// What a chip costs while nothing is watched, and the hover the mark and the words use: the app's own tooltip.
// A chip that is not a watched pull request's must not re-render on the minute clock; one that is re-renders only when
// what it says changes.
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { cloneElement } from "react";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { LOOK_STALE_MS } from "@codecast/shared/contracts/watchedPr";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The tooltip is Radix plumbing that needs a real pointer: what matters here is what it is given, and that its child is the press target.
const labels: unknown[] = [];
const realTooltip = { ...(await import("../ShortcutTooltip")) };
mock.module("../ShortcutTooltip", () => ({ ...realTooltip, ShortcutTooltip: ({ label, children }: any) => { labels.push(label); return cloneElement(children, { "data-tooltip": "yes" }); } }));

const { useWatchSay } = await import("../../hooks/useWatchSay");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");
const { WatchMark, WatchWords } = await import("../WatchMark");

let root: Root;
let renders = 0;
let said: ReturnType<typeof useWatchSay> = null;
function Probe({ watch }: { watch?: { looked_at: number; problem?: any; problem_at?: number } }) {
  renders += 1;
  said = useWatchSay(watch);
  return <span>{said?.short ?? "quiet"}</span>;
}

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  renders = 0;
  said = null;
});
afterEach(async () => { setSystemTime(); await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

const tick = async (times: number) => { for (let i = 0; i < times; i++) await act(async () => tickCoarseClocks()); };

test("a chip with no watch does not re-render on a tick", async () => {
  await act(async () => root.render(<Probe />));
  const first = renders;
  await tick(5);
  expect(renders).toBe(first);
  expect(said).toBeNull();
});

test("a watch that keeps saying the same thing does not re-render either, and one that crosses into 'machine off' re-renders once", async () => {
  const t0 = Date.now();
  setSystemTime(t0);
  await act(async () => root.render(<Probe watch={{ looked_at: t0 - 25 * 60_000 }} />));
  const first = renders;
  setSystemTime(t0 + 60_000);
  await tick(3);
  expect(renders).toBe(first);
  expect(said).toBeNull();
  setSystemTime(t0 + 6 * 60_000);
  await tick(1);
  expect(said?.short).toBe("machine off");
  const crossed = renders;
  await tick(4);
  expect(renders).toBe(crossed);
  expect(document.body.textContent).toBe("machine off");
});

test("a problem grows old by the same clock: signed out becomes 'machine off' when nobody says it again", async () => {
  const t0 = Date.now();
  setSystemTime(t0);
  await act(async () => root.render(<Probe watch={{ looked_at: t0, problem: "signed_out", problem_at: t0 }} />));
  expect(said?.short).toBe("gh signed out");
  setSystemTime(t0 + LOOK_STALE_MS + 60_000);
  await tick(1);
  expect(said?.short).toBe("machine off");
});

test("the mark and the words give their sentence to the app's tooltip, not to a title, and the mark still leads to the fix", async () => {
  const watch = { looked_at: Date.now(), problem: "signed_out" as const, device_id: "dev-1" };
  const say = { kind: "problem" as const, group: "card" as const, words: "Polling stopped: gh is signed out or not installed", short: "gh signed out" };
  let parentPressed = 0;
  labels.length = 0;
  await act(async () => root.render(
    <MemoryRouter>
      <div onClick={() => { parentPressed += 1; }}>
        <WatchMark watch={watch} say={say} />
        <WatchWords say={say} />
      </div>
    </MemoryRouter>,
  ));
  const mark = document.querySelector("[data-watch-mark]") as HTMLAnchorElement;
  const words = document.querySelector("[data-watch-words]") as HTMLElement;
  expect(labels).toEqual([say.words, say.words]);
  expect(mark.getAttribute("data-tooltip")).toBe("yes");
  expect(words.getAttribute("data-tooltip")).toBe("yes");
  expect(mark.getAttribute("title")).toBeNull();
  expect(words.getAttribute("title")).toBeNull();
  expect(mark.getAttribute("href")).toBe("/settings/devices?machine=dev-1");
  // The press reaches the link and stops there: the card behind it is not opened.
  await act(async () => { mark.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
  expect(parentPressed).toBe(0);
});
