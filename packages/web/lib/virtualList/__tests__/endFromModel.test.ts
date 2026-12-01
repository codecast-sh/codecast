import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createEndFromModel } from "../endFromModel";

// A ResizeObserver whose entries are delivered by hand, as the browser does
// after a layout.
let observers: FakeObserver[] = [];
class FakeObserver {
  targets: object[] = [];
  constructor(public cb: (entries: unknown[]) => void) { observers.push(this); }
  observe(t: object) { this.targets.push(t); }
  disconnect() { this.targets = []; }
  deliver(sizes: Map<object, number>) {
    this.cb(this.targets.map((target) => ({ target, contentRect: { height: sizes.get(target)! }, borderBoxSize: [{ blockSize: sizes.get(target)! }] })));
  }
}
const realRO = (globalThis as any).ResizeObserver;
beforeAll(() => { (globalThis as any).ResizeObserver = FakeObserver; });
afterAll(() => { (globalThis as any).ResizeObserver = realRO; });
afterEach(() => { observers = []; });

function setup() {
  let total = 2000;
  let domReads = 0;
  const v: { getTotalSize: () => number; getMaxScrollOffset: () => number } = {
    getTotalSize: () => total,
    getMaxScrollOffset: () => { domReads++; return -1; },
  };
  const spacer = {};
  const content = { querySelector: () => spacer };
  const scroller = { firstElementChild: content } as unknown as HTMLElement;
  const end = createEndFromModel();
  end.apply(v);
  return { v, end, scroller, content, spacer, grow: (by: number) => { total += by; }, reads: () => domReads };
}

describe("createEndFromModel", () => {
  test("before the first entries, the library's own read stands", () => {
    const { v, end, scroller, reads } = setup();
    end.attach(scroller);
    expect(v.getMaxScrollOffset()).toBe(-1);
    expect(reads()).toBe(1);
  });

  test("after them, the end is the rows' model plus what lies outside them, with no read", () => {
    const { v, end, scroller, content, spacer, grow, reads } = setup();
    end.attach(scroller);
    // 2,000 px of rows and a 150 px notice below them in a 500 px scroller.
    observers[0].deliver(new Map<object, number>([[scroller, 500], [content, 2150], [spacer, 2000]]));
    expect(v.getMaxScrollOffset()).toBe(1650);
    // A sent prompt adds a 300 px row: the end moves with the model at once,
    // before the browser has laid the page out again.
    grow(300);
    expect(v.getMaxScrollOffset()).toBe(1950);
    expect(reads()).toBe(0);
  });

  test("a measurement the browser has not laid out yet moves the end by the model alone", () => {
    const { v, end, scroller, content, spacer, grow } = setup();
    end.attach(scroller);
    // The spacer's style already says 2,300 (the library writes it on every
    // measurement), but the entries are from the layout before: 2,000.
    grow(300);
    observers[0].deliver(new Map<object, number>([[scroller, 500], [content, 2150], [spacer, 2000]]));
    expect(v.getMaxScrollOffset()).toBe(1950);
  });

  test("re-applying each render never wraps the library's read twice", () => {
    const { v, end, scroller, reads } = setup();
    end.apply(v);
    end.apply(v);
    end.attach(scroller);
    expect(v.getMaxScrollOffset()).toBe(-1);
    expect(reads()).toBe(1);
  });

  test("a new scroller forgets the old one's sizes", () => {
    const { v, end, scroller, content, spacer } = setup();
    end.attach(scroller);
    observers[0].deliver(new Map<object, number>([[scroller, 500], [content, 2150], [spacer, 2000]]));
    end.attach({ firstElementChild: { querySelector: () => ({}) } } as unknown as HTMLElement);
    expect(v.getMaxScrollOffset()).toBe(-1);
  });
});
