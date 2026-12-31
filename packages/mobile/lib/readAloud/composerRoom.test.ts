import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { composerInputMax, INPUT_MIN_HEIGHT, PILL_HEIGHT, pillShowing, setPillShowing, subscribePillShowing, type InputRoom } from './composerRoom';

// An iPhone 11 Pro: 812 high, a title bar that ends at 84 with a 52 high row of chips under it, a keyboard of about 336.
const TITLE = 84;
const CHIPS = 52;
const phone: InputRoom = { base: Math.round(812 * 0.33), windowHeight: 812, headerBottom: TITLE + CHIPS, keyboardHeight: 336, reserve: 34, chrome: 70, voice: true };

test('without a voice the box keeps its own cap, whatever the room', () => {
  expect(composerInputMax({ ...phone, voice: false })).toBe(268);
  expect(composerInputMax({ ...phone, voice: false, keyboardHeight: 600 })).toBe(268);
});

test('with the pill and the keyboard on a small phone the box is shorter, so the pill stays under the header', () => {
  const max = composerInputMax(phone);
  expect(max).toBeLessThan(268);
  // Header, pill, the box, the rest of the composer, what is under it and the keyboard fit the window.
  expect(phone.headerBottom + PILL_HEIGHT + max + phone.chrome + phone.reserve + phone.keyboardHeight).toBeLessThanOrEqual(812);
});

// The rows above the composer count in what is under it: the signed out banner is about 60 high.
test('on the small phone the pill clears the chips with the banner showing too, and the box keeps at least two lines', () => {
  const both: InputRoom = { ...phone, reserve: phone.reserve + 60 };
  const max = composerInputMax(both);
  expect(max).toBeGreaterThan(INPUT_MIN_HEIGHT);
  const pillTop = both.windowHeight - both.keyboardHeight - both.reserve - both.chrome - max - PILL_HEIGHT;
  expect(pillTop).toBeGreaterThanOrEqual(TITLE + CHIPS);
  // Measured from the title bar alone, the pill would stand behind the chips.
  const blind = composerInputMax({ ...both, headerBottom: TITLE });
  expect(pillTop - (blind - max)).toBeLessThan(TITLE + CHIPS);
});

test('on a large phone the banner costs the box some height, never the pill', () => {
  const large: InputRoom = { ...phone, windowHeight: 956, base: Math.round(956 * 0.33), headerBottom: 102 + CHIPS, keyboardHeight: 346, reserve: phone.reserve + 60 };
  const max = composerInputMax(large);
  expect(large.windowHeight - large.keyboardHeight - large.reserve - large.chrome - max - PILL_HEIGHT).toBeGreaterThanOrEqual(large.headerBottom);
});

test('with the keyboard down there is room for the whole box', () => {
  expect(composerInputMax({ ...phone, keyboardHeight: 0 })).toBe(268);
});

test('a bigger composer chrome (attachments, a queue row) leaves less for the box, and never less than two lines', () => {
  expect(composerInputMax({ ...phone, chrome: 140 })).toBeLessThan(composerInputMax(phone));
  expect(composerInputMax({ ...phone, chrome: 900 })).toBe(INPUT_MIN_HEIGHT);
});

test('a tall phone with the keyboard up keeps the whole box', () => {
  expect(composerInputMax({ ...phone, windowHeight: 956, base: Math.round(956 * 0.33), keyboardHeight: 336 })).toBe(Math.round(956 * 0.33));
});

test('the pill flag tells its listeners once per change', () => {
  const seen: boolean[] = [];
  const off = subscribePillShowing(() => seen.push(pillShowing()));
  setPillShowing(true);
  setPillShowing(true);
  setPillShowing(false);
  off();
  expect(seen).toEqual([true, false]);
});

// The wiring, read from the source: the box's cap comes from the function, the screen says where the box sits.
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', '..', rel), 'utf8');
test('the composer caps its box with composerInputMax while the pill shows', () => {
  const text = read('components/session/MessageComposer.tsx');
  expect(text).toContain('composerInputMax({');
  expect(text).toContain('{ maxHeight: maxInput }');
  expect(text).toContain('onLayout={(e) => setBoxHeight(e.nativeEvent.layout.height)}');
});
test('the session screen tells the composer where the header ends, with every row that floats under the title bar', () => {
  const text = read('app/session/[id].tsx');
  expect(text).toContain('fit={{ headerBottom: insets.top + HEADER_BAR_HEIGHT + floatingRows,');
  expect(text).toContain('floatingRows={floatingHeaderHeight + stickyBannerHeight + handoffHeight}');
  expect(text).toContain('onLayout={(e) => setHandoffHeight(e.nativeEvent.layout.height)}');
});
test('the session screen counts the rows above the composer (the recovery banner, the tag requests) in what the box leaves room for', () => {
  const text = read('app/session/[id].tsx');
  expect(text).toContain('onLayout={(e) => setAboveHeight(e.nativeEvent.layout.height)}');
  expect(text).toContain('reserve: (insets.bottom || 12) + aboveHeight');
});
