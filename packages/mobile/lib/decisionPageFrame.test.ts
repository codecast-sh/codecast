import { expect, test } from 'bun:test';
import { MAX_PAGE_HEIGHT, PAGE_HEIGHT_SCRIPT, readPageHeight, type PageHeight } from './decisionPageFrame';

type Page = { bodyHeight: (frame: number) => number; scroll?: (frame: number) => number; overflowY?: string };

/** The script in a page of the given shape, its frame resized to every height it reports, as the phone does. */
function frame(page: Page) {
  let on: (() => void)[] = [];
  const posted: PageHeight[] = [];
  const win = { innerHeight: 280, innerWidth: 390, addEventListener: (_: string, f: () => void) => on.push(f), ReactNativeWebView: { postMessage: (m: string) => posted.push(readPageHeight(m)!) } };
  const body = {
    children: [],
    getBoundingClientRect: () => ({ height: page.bodyHeight(win.innerHeight) }),
    get clientHeight() { return page.bodyHeight(win.innerHeight); },
    get scrollHeight() { return page.scroll?.(win.innerHeight) ?? page.bodyHeight(win.innerHeight); },
  };
  new Function('window', 'document', 'getComputedStyle', 'ResizeObserver', PAGE_HEIGHT_SCRIPT)(
    win, { body, querySelectorAll: () => [] }, () => ({ overflowY: page.overflowY ?? 'visible' }), class { constructor(f: () => void) { on.push(f); } observe() {} });
  const tick = () => on.forEach((f) => f());
  const settle = () => { for (let i = 0; i < 40; i++) { win.innerHeight = posted.at(-1)!.height; tick(); } return posted.at(-1)!; };
  return { posted, settle, tick, win };
}

test('a page that flows is drawn whole, and follows what loads or opens later', () => {
  let height = 1400;
  const page = frame({ bodyHeight: () => height });
  expect(page.settle()).toEqual({ height: 1400, cut: false });
  for (height of [1900, 2600, 3300, 4100, 5200, 900]) {
    page.tick();
    expect(page.settle()).toEqual({ height, cut: false });
  }
});

test('a page that grows with its frame stops growing and says there is more', () => {
  const page = frame({ bodyHeight: (h) => h + 32 });
  const last = page.settle();
  expect(last.cut).toBe(true);
  expect(last.height).toBeLessThan(450);
  expect(page.posted.length).toBeLessThan(8);
});

test('a page sized in part of its frame settles without being called cut', () => {
  const last = frame({ bodyHeight: (h) => 200 + h / 5 }).settle();
  expect(last.cut).toBe(false);
  expect(last.height).toBeGreaterThanOrEqual(249);
});

test('a page that hides its own end says there is more', () => {
  expect(frame({ bodyHeight: () => 500, scroll: () => 2000, overflowY: 'hidden' }).settle()).toEqual({ height: 500, cut: true });
  expect(frame({ bodyHeight: () => 500, scroll: () => 500, overflowY: 'hidden' }).settle()).toEqual({ height: 500, cut: false });
});

test('turning the phone measures afresh', () => {
  const page = frame({ bodyHeight: (h) => h + 32 });
  const before = page.settle().height;
  page.win.innerWidth = 844;
  page.win.innerHeight = 280;
  page.tick();
  expect(page.posted.at(-1)!.height).toBe(312);
  expect(page.settle().height).toBeLessThanOrEqual(before);
});

test('only a real height is read, and never more than the phone draws', () => {
  for (const data of ['', 'null', '{"type":"other","height":5}', '{"type":"decision-height","height":-1}', '{"type":"decision-height","height":"9"}']) expect(readPageHeight(data)).toBeNull();
  expect(readPageHeight('{"type":"decision-height","height":700}')).toEqual({ height: 700, cut: false });
  expect(readPageHeight(`{"type":"decision-height","height":${MAX_PAGE_HEIGHT + 1}}`)).toEqual({ height: MAX_PAGE_HEIGHT, cut: true });
});
