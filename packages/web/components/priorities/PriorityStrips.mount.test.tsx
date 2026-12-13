// The ten-day strips on /priorities (components/priorities/parts DayStrip),
// mounted in jsdom over the list's fixtures (test-helpers/prioritiesList.tsx).
// Proves: a tap (focus) opens a day's card and a day is no Tab stop; a
// phone-width row draws none; until the typing arrives each strip is its
// baseline with no card.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityStrips.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
// Radix's focus scope walks the popover with a TreeWalker.
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { block, days, mount, view } = await import("../../test-helpers/prioritiesList");

test("a tap on a day (focus, as a touch screen gives it) opens its card; a day is no Tab stop", async () => {
  const { act } = React as any;
  const page = await mount(view());
  try {
    const bars = [...block(page.container, "pri-1").querySelectorAll("[data-priority-head] [data-day]")] as HTMLElement[];
    expect(bars.every((d) => d.getAttribute("tabindex") === "-1")).toBe(true);
    await act(async () => { bars[9].focus(); });
    await page.waitFor(() => !!document.querySelector("[data-day-card]"), 2000);
    expect(document.querySelector("[data-day-card]")!.textContent).toContain("4 messages");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a phone-width list draws no strip in a row's head; a desktop row's strip gives way to its title as the list narrows, oldest day first, until none shows", async () => {
  const phone = await mount(view({ layout: "phone" }));
  try {
    // Its title takes the room and keeps to one line.
    expect(block(phone.container, "pri-1").querySelector("[data-priority-head] [data-day-strip]")).toBeNull();
  } finally {
    await phone.unmount();
  }
  const page = await mount(view({ layout: "wide" }));
  try {
    const columns = [...block(page.container, "pri-1").querySelectorAll("[data-priority-head] [data-day]")].map((d) => d.parentElement!.className);
    expect(columns).toHaveLength(10);
    columns.forEach((c, i) => expect(c).toContain(`[@container(max-width:${16 + 9 - i}rem)]:hidden`));
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the Completed header's bars show where the rows' strips do: none on a phone-width list, gone at the width a row's strip goes", async () => {
  const phone = await mount(view({ layout: "phone" }));
  try {
    expect(phone.container.querySelector("[data-timeline-header]")).not.toBeNull();
    expect(phone.container.querySelector("[data-timeline-bars]")).toBeNull();
  } finally {
    await phone.unmount();
  }
  const page = await mount(view({ layout: "wide" }));
  try {
    const bars = page.container.querySelector("[data-timeline-bars]")!;
    expect(bars.querySelectorAll("[data-count]")).toHaveLength(7);
    expect(bars.className.split(/\s+/)).toContain("[@container(max-width:16rem)]:hidden");
    // No counts beside "Completed": the header is its word and the bars.
    expect(page.container.querySelector("[data-timeline-header]")!.textContent).toBe("Completed");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("the shared day card reads its bar's count live and closes when the bar leaves the page", async () => {
  const { act } = React as any;
  const { DayCardHost, DayStrip } = await import("./parts");
  let set: (next: { counts: number[]; shown: boolean }) => void = () => {};
  function Strip() {
    const [st, setSt] = React.useState({ counts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 4], shown: true });
    set = setSt;
    return st.shown ? <DayStrip counts={st.counts} days={days} todayIndex={9} peak={9} /> : null;
  }
  const page = await mount(<DayCardHost><Strip /></DayCardHost>);
  try {
    const bar = () => page.container.querySelectorAll("[data-day]")[9] as HTMLElement;
    await act(async () => { bar().focus(); });
    await page.waitFor(() => !!document.querySelector("[data-day-card]"), 2000);
    expect(document.querySelector("[data-day-card]")!.textContent).toContain("4 messages");
    // Typing lands while the card is up: it says so.
    await act(async () => { set({ counts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 9], shown: true }); });
    await page.waitFor(() => !!document.querySelector("[data-day-card]")?.textContent?.includes("9 messages"), 2000);
    expect(document.querySelector("[data-day-card]")?.textContent).toContain("9 messages");
    // The bar goes (midnight, a hidden workspace): the card goes with it.
    await act(async () => { set({ counts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 9], shown: false }); });
    await page.waitFor(() => !document.querySelector("[data-day-card]"), 2000);
    expect(document.querySelector("[data-day-card]")).toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);

test("until the typing arrives, each strip is its empty baseline and no day opens a card", async () => {
  const { act } = React as any;
  const page = await mount(view({ history: undefined }));
  try {
    const strip = block(page.container, "pri-1").querySelector("[data-priority-head] [data-day-strip]")!;
    expect(strip.hasAttribute("data-pending")).toBe(true);
    const bars = [...strip.querySelectorAll("[data-day]")];
    expect(bars).toHaveLength(days.length);
    // No count is claimed, each bar is the 2px baseline, and the columns keep the strip's widths.
    expect(bars.every((d) => !d.hasAttribute("data-count"))).toBe(true);
    expect(bars.every((d) => (d.firstElementChild as HTMLElement).style.height === "2px")).toBe(true);
    expect(bars[0].parentElement!.className).toContain("w-[8px]");
    await act(async () => {
      const trigger = bars[9].parentElement!;
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseover", { bubbles: true }));
      trigger.dispatchEvent(new (window as any).MouseEvent("mouseenter", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(document.querySelector("[data-day-card]")).toBeNull();
  } finally {
    await page.unmount();
  }
  // Once it arrives the strip draws the counts.
  const ready = await mount(view());
  try {
    const strip = block(ready.container, "pri-1").querySelector("[data-priority-head] [data-day-strip]")!;
    expect(strip.hasAttribute("data-pending")).toBe(false);
    expect(strip.querySelectorAll("[data-count]")).toHaveLength(days.length);
  } finally {
    await ready.unmount();
  }
}, 60_000);

test("on a touch screen a priority's strip is one 44px tap target over its bars, opening one card for all ten days; a mouse keeps each day's card", async () => {
  const { act } = React as any;
  const page = await mount(view());
  try {
    const strip = block(page.container, "pri-1").querySelector("[data-priority-head] [data-day-strip]")!;
    const taps = strip.querySelectorAll("[data-strip-tap]");
    expect(taps).toHaveLength(1);
    const tap = taps[0] as HTMLElement;
    expect(tap.tagName).toBe("BUTTON");
    // Laid over the bars (absolute in the positioned strip), so they never move; shown only to a coarse pointer, 44px or taller.
    expect(strip.className.split(/\s+/)).toContain("relative");
    for (const cls of ["absolute", "inset-x-0", "hidden", "[@media(pointer:coarse)]:block", "min-h-11", "h-full"]) expect(tap.className.split(/\s+/)).toContain(cls);
    await act(async () => { tap.click(); });
    await page.waitFor(() => !!document.querySelector("[data-strip-card]"), 2000);
    const rows = [...document.querySelectorAll("[data-strip-card] [data-strip-day]")];
    expect(rows.map((r) => r.getAttribute("data-strip-day"))).toEqual(days);
    expect(rows[9].textContent).toContain("4 messages");
    expect(rows[8].textContent).toContain("0 messages");
    expect(tap.getAttribute("aria-controls")).toBe(document.querySelector("[data-strip-card]")!.id);
    // Escape hands focus back to the strip without scrolling to it; a press outside leaves focus where the person went.
    const focused: unknown[] = [];
    const realFocus = tap.focus.bind(tap);
    tap.focus = (o?: FocusOptions) => { focused.push(o); realFocus(o); };
    await act(async () => { document.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    // Radix hands focus back a task after the card unmounts.
    await page.waitFor(() => focused.length > 0, 2000);
    expect(focused).toEqual([{ preventScroll: true }]);
    await act(async () => { tap.click(); });
    await page.waitFor(() => !!document.querySelector("[data-strip-card]"), 2000);
    const Pointer = (window as any).PointerEvent ?? (window as any).MouseEvent;
    await act(async () => { document.body.dispatchEvent(new Pointer("pointerdown", { bubbles: true })); });
    await page.waitFor(() => !document.querySelector("[data-strip-card]"), 2000);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(focused).toHaveLength(1);
    // A mouse still opens each day on its own.
    const bars = [...strip.querySelectorAll("[data-day]")];
    expect(bars).toHaveLength(days.length);
    expect(bars.every((d) => d.getAttribute("tabindex") === "-1")).toBe(true);
  } finally {
    await page.unmount();
  }
}, 60_000);
