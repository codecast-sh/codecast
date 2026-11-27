import { beforeAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { useInboxStore } from "../inboxStore";
import { animatedHideSessions, animatedSetSessionRest } from "../undoActions";

// ct-102770: "Mark needs you" from a session's context menu ran a 284 ms frame,
// 126 ms of it forced layout inside the pointer-up handler. The press handler
// calls these gestures synchronously, so any layout read they make before
// returning (offsetHeight and friends) makes the browser lay out the whole
// page inside the press. Measuring must wait for a later frame.
const ID = "jx7nolayout000000000000000000";

const LAYOUT_READS = ["offsetHeight", "offsetWidth", "offsetTop", "offsetLeft", "clientHeight", "clientWidth", "scrollHeight", "scrollWidth"] as const;
let reads: string[] = [];

beforeAll(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  for (const key of ["window", "document", "MutationObserver", "Element", "HTMLElement", "Event"] as const) {
    (globalThis as any)[key] = (dom.window as any)[key];
  }
  const proto = (dom.window as any).HTMLElement.prototype;
  const elProto = (dom.window as any).Element.prototype;
  for (const prop of LAYOUT_READS) {
    const target = prop in proto ? proto : elProto;
    Object.defineProperty(target, prop, { configurable: true, get() { reads.push(prop); return 40; } });
  }
  for (const fn of ["getBoundingClientRect", "getClientRects"] as const) {
    const orig = elProto[fn];
    elProto[fn] = function (this: Element, ...args: unknown[]) { reads.push(fn); return orig.apply(this, args); };
  }
  (dom.window as any).getComputedStyle = new Proxy((dom.window as any).getComputedStyle, {
    apply(t, self, args) { reads.push("getComputedStyle"); return Reflect.apply(t, self, args); },
  });
});

const seed = () => useInboxStore.setState({
  pending: {},
  sessions: { [ID]: { _id: ID, title: "Row", updated_at: 1 } } as any,
  conversations: { [ID]: { _id: ID, title: "Row" } } as any,
});

const mountCard = () => {
  document.body.innerHTML = "";
  const wrapper = document.createElement("div");
  const card = document.createElement("div");
  card.dataset.sessionId = ID;
  wrapper.appendChild(card);
  document.body.appendChild(wrapper);
  return wrapper;
};

describe("a session gesture reads no layout inside the press that starts it", () => {
  test("animatedSetSessionRest (Mark needs you)", () => {
    seed();
    const wrapper = mountCard();
    reads = [];
    void animatedSetSessionRest(ID, "needs_input");
    const during = reads.slice();
    wrapper.dispatchEvent(new Event("animationend"));
    expect(during).toEqual([]);
  });

  test("animatedHideSessions (stash)", () => {
    seed();
    const wrapper = mountCard();
    reads = [];
    void animatedHideSessions([ID], "stash");
    const during = reads.slice();
    wrapper.dispatchEvent(new Event("animationend"));
    expect(during).toEqual([]);
  });
});
