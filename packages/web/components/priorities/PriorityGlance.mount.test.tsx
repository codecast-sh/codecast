// /priorities at a glance, mounted in jsdom: the Helping on strip
// (components/priorities/HelpingOn). Proves: an empty strip draws nothing;
// each helping line draws the session's mark, the owner's face, the priority
// and milestone, and opens the session; the strip shows five lines and "+n
// more" opens the rest, then "Show less".
// Run: cd packages/web && bun test --isolate components/priorities/PriorityGlance.mount.test.tsx
import { describe, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { mount, row, sess, step } = await import("../../test-helpers/prioritiesList");
const { HelpingOnStrip } = await import("./HelpingOn");

const line = (tag: string, title: string, state: string, extra: Record<string, unknown> = {}) => {
  const s = sess(tag, title, state, 1, { started_by_viewer: true, mine: true, ...extra }) as any;
  return { ...s, target: s.conversation_id, href: `/conversation/${s.conversation_id}` };
};
const ashot = { mine: false, owner: "Ashot Petrosian", owner_image: null, user_id: "ashotuser" };
const ITEMS = [
  { row: row(41, "Faster inbox", 1, [], ashot) as any, step: step("s1", "Cut the boot", "critical") as any, session: line("helpa", "Profile boot", "working") },
  { row: row(42, "Calls that work", 2, [], { ...ashot, owner: "Dana Teammate" }) as any, step: step("s2", "Echo cancel", "critical") as any, session: line("helpb", "Try AEC", "dormant", { mark: "needs_you" }) },
];

describe("HelpingOnStrip", () => {
  test("nothing when the viewer helps on nothing", async () => {
    const page = await mount(<HelpingOnStrip items={[]} layout="wide" />);
    try {
      expect(page.container.querySelector("[data-helping-on]")).toBeNull();
      expect(page.text()).toBe("");
    } finally { await page.unmount(); }
  });

  test("each line: the session's mark, the owner's face, priority and milestone, opening the session", async () => {
    const page = await mount(<HelpingOnStrip items={ITEMS} layout="wide" />);
    try {
      const strip = page.container.querySelector("[data-helping-on]") as HTMLElement;
      expect(strip.textContent).toContain("Helping on2");
      const lines = [...strip.querySelectorAll<HTMLAnchorElement>("[data-helping-item]")];
      expect(lines.map((l) => l.dataset.helpingItem)).toEqual([ITEMS[0].session.short_id, ITEMS[1].session.short_id]);
      const [a, b] = lines;
      expect(a.getAttribute("href")).toBe(ITEMS[0].session.href);
      // Named in full, ending with the word its mark says.
      expect([a.title, a.getAttribute("aria-label")]).toEqual(["Faster inbox — Cut the boot — Profile boot — Working", "Faster inbox — Cut the boot — Profile boot — Working"]);
      expect(b.getAttribute("aria-label")).toBe("Calls that work — Echo cancel — Try AEC — Needs you");
      expect(a.querySelector("[data-status-mark]")?.getAttribute("data-status-mark")).toBe("working");
      // The inbox's own mark wins over the session's state, as a milestone's session row draws it.
      expect(b.querySelector("[data-status-mark]")?.getAttribute("data-status-mark")).toBe("needs_you");
      expect(a.querySelector("[data-face]")?.getAttribute("data-face")).toBe("Ashot Petrosian");
      expect(b.querySelector("[data-face]")?.getAttribute("data-face")).toBe("Dana Teammate");
      expect(a.textContent).toBe("A" + "Faster inbox·Cut the boot");
    } finally { await page.unmount(); }
  });
});

describe("HelpingOnStrip cap", () => {
  const seven = Array.from({ length: 7 }, (_, i) => ({
    row: row(50 + i, `Teammate work ${i}`, i + 1, [], ashot) as any,
    step: step("s1", `Milestone ${i}`, "critical") as any,
    session: line(`cap${i}`, `Session ${i}`, "working"),
  }));
  const shown = (c: Element) => [...c.querySelectorAll<HTMLElement>("[data-helping-item]")].map((l) => l.dataset.helpingItem);

  test("seven lines: the first five and +2 more; pressed, all seven and Show less; pressed again, five", async () => {
    const page = await mount(<HelpingOnStrip items={seven} layout="wide" />);
    try {
      const c = page.container;
      expect(c.textContent).toContain("Helping on7");
      expect(shown(c)).toEqual(seven.slice(0, 5).map((x) => x.session.short_id));
      const more = c.querySelector("[data-helping-more]") as HTMLButtonElement;
      expect(more.tagName).toBe("BUTTON");
      expect(more.textContent).toBe("+2 more");
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(more.className).toContain("[@media(pointer:coarse)]:min-h-11");
      await act(async () => { more.click(); });
      expect(shown(c)).toEqual(seven.map((x) => x.session.short_id));
      expect(more.textContent).toBe("Show less");
      expect(more.getAttribute("aria-expanded")).toBe("true");
      await act(async () => { more.click(); });
      expect(shown(c)).toHaveLength(5);
      expect(more.textContent).toBe("+2 more");
    } finally { await page.unmount(); }
  });

  test("five lines or fewer: all of them, no toggle", async () => {
    const page = await mount(<HelpingOnStrip items={seven.slice(0, 5)} layout="wide" />);
    try {
      expect(shown(page.container)).toHaveLength(5);
      expect(page.container.querySelector("[data-helping-more]")).toBeNull();
    } finally { await page.unmount(); }
  });
});
