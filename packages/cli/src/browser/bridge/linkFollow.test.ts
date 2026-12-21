import { describe, expect, test } from "bun:test";
import { followAsLink } from "./linkFollow.js";

type Listener = (e: { defaultPrevented: boolean }) => void;

/**
 * A tab that runs the follow script against a stand-in page. `route` is what
 * the page does inside location.assign, as Chrome does it (measured in Chrome
 * 159): a kept load commits, or opens a transition, before the call returns.
 */
function tab(url: string, route: (page: { commit: (url: string) => void; saveState: () => void; hold: () => void; cancel: () => void; load: (loader: string, ms: number) => void }, target: string) => void) {
  const frame: Record<string, unknown> = { id: "F", loaderId: "L1", url };
  const assigned: string[] = [];
  const listeners: Record<string, Set<Listener>> = { navigate: new Set(), currententrychange: new Set() };
  const navigation = {
    transition: null as object | null,
    currentEntry: { url },
    addEventListener: (type: string, l: Listener) => void listeners[type]!.add(l),
    removeEventListener: (type: string, l: Listener) => void listeners[type]!.delete(l),
  };
  const fire = (type: string, e = { defaultPrevented: false }) => listeners[type]!.forEach((l) => l(e));
  const location = {
    assign: (target: string) => {
      assigned.push(target);
      const event = { defaultPrevented: false };
      fire("navigate", event);
      route(
        {
          commit: (to) => { frame.url = to; navigation.currentEntry = { url: to }; fire("currententrychange"); },
          saveState: () => fire("currententrychange"),
          hold: () => void (navigation.transition = {}),
          cancel: () => void (event.defaultPrevented = true),
          load: (loader, ms) => void setTimeout(() => Object.assign(frame, { loaderId: loader, url: target }), ms),
        },
        target,
      );
    },
  };
  const cdp = async (method: string, params: Record<string, unknown>) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { ...frame } } };
    if (method === "Runtime.evaluate") return { result: { value: new Function("window", "location", `return ${params.expression}`)({ navigation }, location) } };
    throw new Error(`unexpected ${method}`);
  };
  return { cdp, assigned, frame, listening: () => listeners.navigate!.size + listeners.currententrychange!.size };
}

const FROM = "https://app.example.org/spa";

describe("followAsLink", () => {
  test("a load the router keeps in the document is answered at once, wherever the URL ends up", async () => {
    const routes: Array<[string, Parameters<typeof tab>[1]]> = [
      ["the target", (p, to) => p.commit(to)],
      ["a redirect", (p, to) => { p.commit(to); p.commit(`${to}/home`); }],
      ["back where it started", (p, to) => { p.commit(to); p.commit(FROM); }],
      ["not yet committed", (p) => p.hold()],
    ];
    for (const [name, route] of routes) {
      const t = tab(FROM, route);
      const started = Date.now();
      expect({ name, got: await followAsLink(t.cdp, { url: "https://app.example.org/next" }) }).toEqual({ name, got: { frameId: "F" } });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(t.listening()).toBe(0);
    }
  });

  test("a page that changes its own URL while a load is on its way is not taken for the load", async () => {
    const t = tab(FROM, (p) => p.load("L2", 300));
    setTimeout(() => (t.frame.url = `${FROM}?tick=1`), 20);
    expect(await followAsLink(t.cdp, { url: "https://app.example.org/s?k=milk bread" })).toEqual({ frameId: "F", loaderId: "L2" });
    expect(t.assigned).toEqual(["https://app.example.org/s?k=milk%20bread"]);
  });

  test("a page that saves its history state on the way out (vue-router, in beforeunload) has not kept the load", async () => {
    const t = tab(FROM, (p) => { p.saveState(); p.load("L2", 100); });
    expect(await followAsLink(t.cdp, { url: "https://app.example.org/next" })).toEqual({ frameId: "F", loaderId: "L2" });
  });

  test("a load the page cancels is left to Page.navigate, which a page cannot cancel", async () => {
    expect(await followAsLink(tab(FROM, (p) => p.cancel()).cdp, { url: "https://app.example.org/next" })).toBeNull();
  });

  test("the URL the tab is on, or a fragment of it, is left to Page.navigate", async () => {
    for (const url of [FROM, `${FROM}#part`, `${FROM}#`]) {
      const t = tab(FROM, () => {});
      expect(await followAsLink(t.cdp, { url })).toBeNull();
      expect(t.assigned).toEqual([]);
    }
  });

  test("another origin, a caller's own referrer, or a non-web URL is left to Page.navigate", async () => {
    const t = tab(FROM, () => {});
    expect(await followAsLink(t.cdp, { url: "https://other.test/" })).toBeNull();
    expect(await followAsLink(t.cdp, { url: "https://app.example.org/b", referrer: "https://x.test/" })).toBeNull();
    expect(await followAsLink(t.cdp, { url: "about:blank" })).toBeNull();
    expect(t.assigned).toEqual([]);
  });
});
