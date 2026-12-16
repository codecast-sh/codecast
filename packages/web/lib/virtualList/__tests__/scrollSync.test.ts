import { afterEach, beforeEach, expect, test } from "bun:test";
import { afterLayout } from "../../afterLayout";
import { createScrollSync } from "../scrollSync";

// A ResizeObserver whose deliveries run by hand: the browser's layout, then
// its resize pass.
let deliver: () => void = () => {};
class ManualObserver {
  constructor(private cb: () => void) {}
  observe() { deliver = () => { deliver = () => {}; this.cb(); }; }
  unobserve() {}
  disconnect() {}
}
const saved = { ro: (globalThis as any).ResizeObserver, doc: (globalThis as any).document };
beforeEach(() => {
  (globalThis as any).ResizeObserver = ManualObserver;
  (globalThis as any).document = { documentElement: {} };
});
afterEach(() => {
  deliver();
  (globalThis as any).ResizeObserver = saved.ro;
  (globalThis as any).document = saved.doc;
});

// A reader seeking with rows 0-4 mounted, while the virtualizer wants 5-9:
// a measurement commits the new range, whose rows ask to read layout.
function setup(commitAsks: (read: string[]) => void = (read) => afterLayout(() => read.push("row"))) {
  const read: string[] = [];
  const instance = {
    getVirtualItems: () => [5, 6, 7, 8, 9].map((index) => ({ index, key: index })),
    itemSizeCache: { has: () => true },
    elementsCache: new Map(),
  } as any;
  const sync = createScrollSync({
    seek: () => ({ wrote() {}, reader: () => true }),
    mounted: () => ({ firstIndex: 0, lastIndex: 4 }) as any,
    commit: () => commitAsks(read),
  });
  return { sync, instance, read };
}

const microtasks = () => new Promise<void>((r) => setTimeout(r, 0));

test("a measurement from a row's measure ref commits before layout: its rows wait for the resize pass", async () => {
  const { sync, instance, read } = setup();
  sync.changed(instance, false);
  await microtasks();
  expect(read).toEqual([]);
  deliver();
  expect(read).toEqual(["row"]);
});

test("a measurement from a row's resize callback commits after layout: its rows read right after the commit", async () => {
  const { sync, instance, read } = setup();
  sync.resized();
  sync.changed(instance, false);
  await Promise.resolve();
  await Promise.resolve();
  expect(read).toEqual(["row"]);
});

test("a microtask the resize callback's commit leaves behind (a MutationObserver) still reads before paint", async () => {
  const { sync, instance, read } = setup((r) => queueMicrotask(() => afterLayout(() => r.push("header"))));
  sync.resized();
  sync.changed(instance, false);
  for (let i = 0; i < 4; i++) await Promise.resolve();
  expect(read).toEqual(["header"]);
});
