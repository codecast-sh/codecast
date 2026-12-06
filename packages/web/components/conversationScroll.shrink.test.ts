import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Virtualizer } from "@tanstack/react-virtual";
import * as scroll from "./conversationScroll";
import { shouldAdjustScrollForResize, shouldFollowStreaming, shouldResumeFollow } from "./conversationScroll";

// ct-106271: a conversation left following its newest output stopped following
// with nobody touching the page. When the end of the transcript gets shorter
// (a streamed block collapses, a placeholder row goes away), the browser pulls
// scrollTop up to the new maximum. ConversationView's scroll handler latched
// that drop as the reader scrolling up, and only the reader moving down turns
// following back on, so the next output landed below the fold.
//
// The latch decision belongs in conversationScroll as `shouldStopFollow`, fed
// the scroll delta, the pagination cooldown and whether the reader's own input
// is moving the view up (touch, key, scrollbar drag; a wheel-up already latches
// in its own handler). Until it exists, this file runs the handler's inline
// rule, and checks that the rule is still the one in the component.
type StopInput = { scrolledUp: boolean; cooldownActive: boolean; readerMovingUp: boolean };
const INLINE_RULE = "if (scrolledUp && Date.now() >= paginationCooldownRef.current) {";
const inlineRule = (i: StopInput) => i.scrolledUp && !i.cooldownActive;
const shouldStopFollow: (i: StopInput) => boolean =
  (scroll as unknown as { shouldStopFollow?: (i: StopInput) => boolean }).shouldStopFollow ?? inlineRule;

// The real virtualizer over a fake scroller, with the feed's resize rule, the
// scroll handler's follow latch and the drift reconciler's tick (scroll to the
// end when within 100px and following), as in conversationScroll.resume.test.
function setup() {
  const win = { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, setTimeout, clearTimeout };
  let userScrolled = false;
  let lastTop = 0;
  const readerMovingDown = false;
  const readerMovingUp = false;
  const onScroll = () => {
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const scrolledDown = el.scrollTop > lastTop + 2;
    const scrolledUp = el.scrollTop < lastTop - 2;
    lastTop = el.scrollTop;
    if (shouldStopFollow({ scrolledUp, cooldownActive: false, readerMovingUp })) userScrolled = true;
    if (shouldResumeFollow({ nearBottom: distance < 100, scrolledDown, readerMovingDown })) userScrolled = false;
    v.setOptions({ ...v.options, anchorTo: shouldFollowStreaming(userScrolled) ? "end" : undefined });
  };
  let onOffset: (offset: number, isScrolling: boolean) => void = () => {};
  const el = {
    scrollTop: 0, clientHeight: 500,
    get scrollHeight() { return v.getTotalSize(); },
    ownerDocument: { defaultView: win },
    addEventListener() {}, removeEventListener() {},
  };
  const scrollTo = (top: number) => {
    el.scrollTop = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
    onOffset(el.scrollTop, false);
    onScroll();
  };
  const v: Virtualizer<any, any> = new Virtualizer({
    count: 20,
    getScrollElement: () => el,
    estimateSize: (i) => (i === 19 ? 1200 : 100),
    observeElementRect: (_i, cb) => { cb({ width: 800, height: 500 }); return () => {}; },
    observeElementOffset: (_i, cb) => { onOffset = cb; cb(0, false); return () => {}; },
    scrollToFn: (offset, { adjustments = 0 } = {}) => scrollTo(offset + adjustments),
    anchorTo: "end",
    scrollEndThreshold: 8,
  });
  v.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const inst = instance as unknown as { getScrollOffset: () => number; scrollAdjustments: number };
    return shouldAdjustScrollForResize({ itemStart: item.start, scrollOffset: inst.getScrollOffset() + (inst.scrollAdjustments ?? 0), scrollDirection: instance.scrollDirection, held: false });
  };
  v._didMount();
  v._willUpdate();
  const bottom = () => el.scrollHeight - el.clientHeight;
  const distance = () => el.scrollHeight - el.scrollTop - el.clientHeight;
  scrollTo(bottom());
  let size = 1200;
  // The last row changes height. When the document gets shorter than where the
  // view sits, the browser clamps scrollTop and fires a scroll event; nobody
  // touched the page.
  const lastRowResizes = (delta: number) => {
    v.resizeItem(19, (size += delta));
    if (el.scrollTop > bottom()) scrollTo(el.scrollTop);
    if (distance() < 100 && !userScrolled) scrollTo(bottom());
  };
  return { lastRowResizes, distance, following: () => !userScrolled };
}

test("the test's latch is the one ConversationView runs", () => {
  if ((scroll as { shouldStopFollow?: unknown }).shouldStopFollow) return;
  const src = readFileSync(join(import.meta.dir, "ConversationView.tsx"), "utf8");
  expect(src).toContain(INLINE_RULE);
});

test("a conversation following its newest output keeps following when the end of the transcript gets shorter", () => {
  const { lastRowResizes, distance, following } = setup();
  expect(following()).toBe(true);
  lastRowResizes(-300); // a streamed block collapses at the end
  expect(following()).toBe(true);
  for (let i = 0; i < 6; i++) lastRowResizes(+80); // new output arrives
  expect(distance()).toBeLessThan(8);
});
