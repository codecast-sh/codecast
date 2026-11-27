import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";
import { LabelChipsRow } from "../LabelChipsRow";
import { MemoryRouter } from "react-router";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-102688: in replay rp-28159 a person pressed the session panel's "+19"
// pill five times in nine seconds, then "+18" twice more, with "no sign the
// app had heard them". The pill looks the same open or closed: nothing on the
// button itself answers a press. Each press must show on the pill: it reads
// pressed (aria-expanded and a distinct look) exactly while its list is open,
// across a burst of fast presses.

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

const A = "mh73xedd7ep2nmr082mqnxts2x86kzfy";
const B = "jx75sqw53801qvexsvem39mbhh88c8wt";

beforeEach(() => {
  useInboxStore.setState({
    buckets: {
      [A]: { _id: A, name: "growth", sort_order: 0 },
      [B]: { _id: B, name: "outreach", sort_order: 1 },
    } as any,
    activeBucketFilter: null,
    activeProjectFilter: null,
    chipFilterExclude: false,
    extraBucketFilters: [],
    extraProjectFilters: [],
    activeProjectPath: null,
  } as any);
});

const popoverEl = () =>
  [...document.body.querySelectorAll("div")].find((d) => (d.getAttribute("class") || "").includes("z-[9999]"));

test("the +N pill shows it was pressed while its list is open, across five fast presses", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <MemoryRouter>
        <LabelChipsRow
          bucketCounts={{}}
          projectCounts={[]}
          projectPathByName={{}}
          machineCounts={[]}
          priorityCounts={[]}
          dropSessionOnLabel={() => {}}
        />
      </MemoryRouter>,
    ),
  );
  const pill = [...container.querySelectorAll("button")].find((b) => /^\+\d+$/.test((b.textContent || "").trim())) as HTMLElement;
  try {
    expect(pill).toBeTruthy();
    pill.getBoundingClientRect = () =>
      ({ left: 900, right: 940, top: 80, bottom: 100, width: 40, height: 20, x: 900, y: 80, toJSON() {} }) as DOMRect;
    const closedClass = pill.getAttribute("class");
    const states: Array<{ open: boolean; expanded: string | null; looksPressed: boolean }> = [];
    for (let i = 0; i < 5; i++) {
      await act(() => {
        pill.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true }));
        pill.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      });
      states.push({
        open: !!popoverEl(),
        expanded: pill.getAttribute("aria-expanded"),
        looksPressed: pill.getAttribute("class") !== closedClass,
      });
    }
    expect(states).toEqual([
      { open: true, expanded: "true", looksPressed: true },
      { open: false, expanded: "false", looksPressed: false },
      { open: true, expanded: "true", looksPressed: true },
      { open: false, expanded: "false", looksPressed: false },
      { open: true, expanded: "true", looksPressed: true },
    ]);
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});
