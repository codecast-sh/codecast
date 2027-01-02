import { useLayoutEffect, type RefObject } from "react";
import { designLayout, SWIPE, swipePicture } from "@codecast/shared/contracts/designLayout";
import { scrollParentOf } from "../../lib/scrollWithin";

// Sizes a design card's pictures to the pane it is read in (contracts/designLayout), so every version and its answer
// shows without scrolling. It writes two css variables on the stage (designStage.css reads them) before the browser
// paints, and again when the pane or the stage changes size. What the person opens or types (the background, a longer
// note) never resizes the pictures under them.

/** An answer button's label stays readable at this width. */
const MIN_CELL = 170;
/** Air under the last answer. */
const FOOT = 12;

export function useDesignFit(ref: RefObject<HTMLDivElement | null>, { ratios, versions }: { ratios: readonly number[]; versions: boolean }) {
  const key = ratios.join();
  useLayoutEffect(() => {
    const stage = ref.current;
    const row = stage?.querySelector<HTMLElement>(".design-row");
    const answer = stage?.closest<HTMLElement>(".design-answer");
    if (!stage || !row || !answer) return;
    const pane = scrollParentOf(stage);
    // A card in a list is measured from its own top, a card that fills the pane from the top of what the pane scrolls.
    const card = stage.closest<HTMLElement>("[data-design-card]");
    const height = (el: Element | null | undefined) => (el as HTMLElement | null)?.offsetHeight ?? 0;
    const fit = () => {
      if (!row.clientWidth) return;
      const style = getComputedStyle(row);
      const px = (v: string) => parseFloat(v) || 0;
      const from = card ? card.getBoundingClientRect().top : pane ? pane.getBoundingClientRect().top - pane.scrollTop : 0;
      const above = stage.getBoundingClientRect().top - from - height(answer.parentElement?.querySelector("[data-design-words]"));
      // The tallest of these in any version, with the gap a version keeps between its parts.
      const tallest = (part: string) => { const all = versions ? [...row.querySelectorAll(part)].map(height) : []; return all.length ? Math.max(...all) + 12 : 0; };
      const swipes = style.overflowX === "auto";
      const space = {
        ratios,
        width: row.clientWidth - px(style.paddingLeft) - px(style.paddingRight),
        height: (pane?.clientHeight ?? window.innerHeight) - above - px(style.paddingTop) - px(style.paddingBottom)
          - height(stage.querySelector(".design-flip")) - (versions ? 0 : height(answer.querySelector("[data-design-foot]"))) - FOOT,
        gap: px(style.columnGap),
        under: tallest(".design-pick"),
        between: tallest(".design-more"),
        even: versions,
        minCell: MIN_CELL,
      };
      const { columns, picture } = swipes
        ? { columns: 1, picture: swipePicture({ ...space, width: space.width * (ratios.length < 2 ? 1 : versions ? SWIPE.versions : SWIPE.one) }) }
        : designLayout(space);
      stage.style.setProperty("--design-picture", `${picture}px`);
      stage.style.setProperty("--design-columns", String(columns));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    // On the next frame: resizing the stage inside its own observer's turn is the browser's "ResizeObserver loop" error.
    let frame = 0;
    const watch = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(fit); });
    watch.observe(stage);
    if (pane) watch.observe(pane);
    return () => { cancelAnimationFrame(frame); watch.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, key, versions]);
}
