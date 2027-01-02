// What a view does once its page is up: the press, or the pointer held over a reference, that it exists to show.
import type { Step } from "./catalogue";

const until = async (find: () => Element | null | undefined, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 60))) { const el = find(); if (el) return el as HTMLElement; }
  return null;
};

export async function run(steps: ReadonlyArray<Step>) {
  for (const step of steps) {
    const selector = "press" in step ? step.press : "hover" in step ? step.hover : "wait" in step ? step.wait : step.scroll;
    const el = await until(() => document.querySelectorAll(selector)["press" in step ? step.nth ?? 0 : 0]);
    if (!el) return console.warn(`[gallery] nothing matches ${selector}`);
    // The page settles before it is touched, as a person's hand would wait for it.
    await new Promise((r) => setTimeout(r, 400));
    if ("press" in step) el.click();
    if ("scroll" in step) el.scrollIntoView({ block: "center" });
    if ("hover" in step) {
      el.scrollIntoView({ block: "center" });
      const { x, y } = el.getBoundingClientRect();
      const where = { bubbles: true, clientX: x + 20, clientY: y + 6 };
      el.dispatchEvent(new PointerEvent("pointerover", where));
      el.dispatchEvent(new MouseEvent("mouseover", where));
      window.dispatchEvent(new MouseEvent("mousemove", { ...where, movementX: 3 }));
    }
  }
}
