import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { composerInputMax, INPUT_MIN_HEIGHT, PILL_HEIGHT, pillShowing, setPillShowing, subscribePillShowing, type InputRoom } from './composerRoom';

// An iPhone 11 Pro: 812 high, a header of about 91, a keyboard of about 336.
const phone: InputRoom = { base: Math.round(812 * 0.33), windowHeight: 812, headerBottom: 91, keyboardHeight: 336, reserve: 34, chrome: 70, voice: true };

test('without a voice the box keeps its own cap, whatever the room', () => {
  expect(composerInputMax({ ...phone, voice: false })).toBe(268);
  expect(composerInputMax({ ...phone, voice: false, keyboardHeight: 600 })).toBe(268);
});

test('with the pill and the keyboard on a small phone the box is shorter, so the pill stays under the header', () => {
  const max = composerInputMax(phone);
  expect(max).toBeLessThan(268);
  // Header, pill, the box, the rest of the composer, what is under it and the keyboard fit the window.
  expect(91 + PILL_HEIGHT + max + phone.chrome + phone.reserve + phone.keyboardHeight).toBeLessThanOrEqual(812);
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
test('the session screen tells the composer where the header ends', () => {
  expect(read('app/session/[id].tsx')).toContain('fit={{ headerBottom: insets.top + HEADER_BAR_HEIGHT');
});
test('the session screen counts the rows above the composer (the recovery banner, the tag requests) in what the box leaves room for', () => {
  const text = read('app/session/[id].tsx');
  expect(text).toContain('onLayout={(e) => setAboveHeight(e.nativeEvent.layout.height)}');
  expect(text).toContain('reserve: (insets.bottom || 12) + aboveHeight');
});
