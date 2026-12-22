import { describe, expect, test } from "bun:test";
import { clampPoint, createHumanInput, humanInputEnabled, KEY_GAP_MS, KEYED_TEXT_MAX, keyPresses, KEY_PACED_BURST, MAX_MOVE_MS, NAV_GAP_MS, NAV_WINDOW_MS, navSite, PRESS_MS, TEXT_FOCUS_PROBE, trajectory, typeAsKeys } from "./humanInput.js";

/** Deterministic rand. */
function seeded(seed = 7) {
  let s = seed;
  return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
}

/** A fake clock: sleeps advance it, sends are recorded with their time. */
function rig(enabled = true) {
  let t = 0;
  const sent: Array<{ at: number; method: string; params: Record<string, unknown> }> = [];
  const h = createHumanInput({ now: () => t, sleep: async (ms) => void (t += Math.max(0, ms)), rand: seeded(), enabled: () => enabled });
  const send = async (method: string, params: Record<string, unknown>) => {
    sent.push({ at: t, method, params });
    if (method === "Page.getLayoutMetrics") return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } };
    return {};
  };
  /** What the caller does: pace, then send the event itself. */
  const dispatch = async (method: string, params: Record<string, unknown>) => {
    await h.beforeInput("tab", method, params, send);
    await send(method, params);
  };
  return { sent, dispatch, now: () => t };
}

describe("trajectory", () => {
  test("a curved path ending near the target, timed by distance and capped", () => {
    const short = trajectory({ x: 0, y: 0 }, { x: 60, y: 0 }, seeded());
    const long = trajectory({ x: 0, y: 0 }, { x: 1200, y: 600 }, seeded());
    const time = (p: typeof short) => p.reduce((s, x) => s + x.delay, 0);
    expect(time(long)).toBeGreaterThan(time(short));
    expect(time(long)).toBeLessThanOrEqual(MAX_MOVE_MS + 20);
    // Curved: some point leaves the straight line from (0,0) to (1200,600).
    const offLine = long.some(({ point }) => Math.abs(point.y - point.x / 2) > 5);
    expect(offLine).toBe(true);
    const last = long[long.length - 1].point;
    expect(Math.hypot(last.x - 1200, last.y - 600)).toBeLessThan(40);
  });

  test("no movement for a target under 2px away", () => {
    expect(trajectory({ x: 10, y: 10 }, { x: 11, y: 10 })).toEqual([]);
  });

  test("clampPoint keeps the pointer on screen", () => {
    expect(clampPoint({ x: -5, y: 900 }, { width: 100, height: 800 })).toEqual({ x: 0, y: 799 });
  });
});

describe("createHumanInput", () => {
  test("a click becomes a path of moves, a settle, and a 60-140 ms press", async () => {
    const r = rig();
    const at = { x: 400, y: 300, button: "left", clickCount: 1 };
    await r.dispatch("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none" });
    await r.dispatch("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
    await r.dispatch("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
    const mouse = r.sent.filter((s) => s.method === "Input.dispatchMouseEvent");
    const moves = mouse.filter((s) => s.params.type === "mouseMoved");
    expect(moves.length).toBeGreaterThan(5);
    const press = mouse.find((s) => s.params.type === "mousePressed")!;
    const release = mouse.find((s) => s.params.type === "mouseReleased")!;
    const held = release.at - press.at;
    expect(held).toBeGreaterThanOrEqual(PRESS_MS[0]);
    expect(held).toBeLessThanOrEqual(PRESS_MS[1]);
    // Off dead centre by a pixel or two, the same spot for press and release.
    expect(Math.abs((press.params.x as number) - 400)).toBeLessThan(6);
    expect(press.params.x).toBe(release.params.x);
  });

  test("keys are 30-110 ms apart", async () => {
    const r = rig();
    for (const key of "abcd") {
      await r.dispatch("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
      await r.dispatch("Input.dispatchKeyEvent", { type: "keyUp", key });
    }
    const downs = r.sent.filter((s) => s.params.type === "keyDown").map((s) => s.at);
    for (let i = 1; i < downs.length; i++) {
      expect(downs[i] - downs[i - 1]).toBeGreaterThanOrEqual(KEY_GAP_MS[0]);
      expect(downs[i] - downs[i - 1]).toBeLessThanOrEqual(KEY_GAP_MS[1]);
    }
  });

  test("off: events pass straight through, untouched and instant", async () => {
    const r = rig(false);
    const p = { type: "mousePressed", x: 400, y: 300, button: "left" };
    await r.dispatch("Input.dispatchMouseEvent", p);
    expect(r.sent).toHaveLength(1);
    expect(p.x).toBe(400);
    expect(r.now()).toBe(0);
  });

  test("other CDP methods are never paced", async () => {
    const r = rig();
    await r.dispatch("Runtime.evaluate", { expression: "1" });
    expect(r.sent).toHaveLength(1);
    expect(r.now()).toBe(0);
  });
});

describe("humanInputEnabled", () => {
  test("on by default; the machine setting can turn it off, and the env decides over both", () => {
    expect(humanInputEnabled({}, () => undefined)).toBe(true);
    expect(humanInputEnabled({}, () => false)).toBe(false);
    expect(humanInputEnabled({ CAST_BROWSER_HUMAN_INPUT: "0" }, () => true)).toBe(false);
    expect(humanInputEnabled({ CAST_BROWSER_HUMAN_INPUT: "on" }, () => false)).toBe(true);
  });
});

describe("page loads", () => {
  function navRig(enabled = true) {
    let t = 0;
    const h = createHumanInput({ now: () => t, sleep: async (ms) => void (t += Math.max(0, ms)), rand: seeded(), enabled: () => enabled });
    const at: number[] = [];
    const load = async (url: string) => {
      await h.beforeNavigate(url);
      at.push(t);
    };
    return { load, at, advance: (ms: number) => void (t += ms) };
  }

  test("two loads on a site go at once, the rest are spaced 4-8 s apart, whatever the subdomain", async () => {
    const r = navRig();
    for (const q of ["milk", "chicken", "carrots", "celery"]) await r.load(`https://www.amazon.com/s?k=${q}`);
    await r.load("https://smile.amazon.com/s?k=dill");
    expect(r.at[1] - r.at[0]).toBe(0);
    for (let i = 2; i < r.at.length; i++) {
      expect(r.at[i] - r.at[i - 1]).toBeGreaterThanOrEqual(NAV_GAP_MS[0]);
      expect(r.at[i] - r.at[i - 1]).toBeLessThanOrEqual(NAV_GAP_MS[1]);
    }
  });

  test("loads that are already spaced, on other sites, or on local addresses never wait", async () => {
    const r = navRig();
    await r.load("https://www.amazon.com/");
    await r.load("https://www.amazon.com/cart");
    await r.load("https://example.com/");
    for (let i = 0; i < 5; i++) await r.load(`http://localhost:3000/p${i}`);
    for (let i = 0; i < 5; i++) await r.load(`http://192.168.1.4/p${i}`);
    r.advance(NAV_WINDOW_MS);
    await r.load("https://www.amazon.com/s?k=x");
    expect(new Set(r.at).size).toBe(2);
  });

  test("however many tabs load a site at once, none waits more than one full gap", async () => {
    const waits: number[] = [];
    const h = createHumanInput({ now: () => 0, sleep: async (ms) => void waits.push(Math.max(0, ms)), rand: seeded(), enabled: () => true });
    await Promise.all(Array.from({ length: 8 }, (_, i) => h.beforeNavigate(`https://www.amazon.com/s?k=${i}`)));
    expect(waits).toHaveLength(8);
    expect(Math.max(...waits)).toBeLessThanOrEqual(NAV_GAP_MS[1]);
    expect(Math.max(...waits)).toBeGreaterThan(0);
  });

  test("off, nothing waits", async () => {
    const r = navRig(false);
    for (let i = 0; i < 5; i++) await r.load(`https://www.amazon.com/s?k=${i}`);
    expect(new Set(r.at).size).toBe(1);
  });

  test("navSite groups a site's names and leaves local addresses out", () => {
    expect(navSite("https://www.amazon.co.uk/s?k=a")).toBe("amazon.co.uk");
    expect(navSite("http://localhost:8765/")).toBeNull();
    expect(navSite("http://10.0.0.2/")).toBeNull();
    expect(navSite("about:blank")).toBeNull();
  });
});

describe("a long type", () => {
  test("paces only the first keys of a burst, so 500 characters stay a few seconds", async () => {
    const r = rig();
    for (let i = 0; i < 500; i++) await r.dispatch("Input.dispatchKeyEvent", { type: "keyDown", text: "a" });
    expect(r.now()).toBeLessThan(KEY_PACED_BURST * KEY_GAP_MS[1]);
    expect(r.now()).toBeGreaterThan(0);
  });

  test("off, it sends every key at once", async () => {
    const r = rig(false);
    for (let i = 0; i < 500; i++) await r.dispatch("Input.dispatchKeyEvent", { type: "keyDown", text: "a" });
    expect(r.now()).toBe(0);
  });
});

describe("keyPresses", () => {
  const downs = (ev: Array<Record<string, unknown>>) => ev.filter((e) => e.type === "keyDown");
  test("plain text becomes each key's own press, with the code and keyCode of a US keyboard", () => {
    const ev = keyPresses("hi 2,")!;
    expect(downs(ev).map((e) => e.text).join("")).toBe("hi 2,");
    expect(ev).toHaveLength(10);
    expect(ev[0]).toMatchObject({ type: "keyDown", key: "h", code: "KeyH", windowsVirtualKeyCode: 72 });
    expect(ev[0].modifiers).toBeUndefined();
    expect(downs(ev)[2]).toMatchObject({ key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    expect(downs(ev)[4]).toMatchObject({ key: ",", code: "Comma", windowsVirtualKeyCode: 188 });
  });

  test("a shifted character is wrapped in a real Shift press", () => {
    expect(keyPresses("H%")!.map((e) => [e.type, e.key, e.code, e.windowsVirtualKeyCode])).toEqual([
      ["rawKeyDown", "Shift", "ShiftLeft", 16],
      ["keyDown", "H", "KeyH", 72],
      ["keyUp", "H", "KeyH", 72],
      ["keyUp", "Shift", "ShiftLeft", 16],
      ["rawKeyDown", "Shift", "ShiftLeft", 16],
      ["keyDown", "%", "Digit5", 53],
      ["keyUp", "%", "Digit5", 53],
      ["keyUp", "Shift", "ShiftLeft", 16],
    ]);
  });

  test("every printable ASCII character has a physical key", () => {
    let all = "";
    for (let c = 0x20; c <= 0x7e; c++) all += String.fromCharCode(c);
    for (let i = 0; i < all.length; i += KEYED_TEXT_MAX) {
      for (const e of keyPresses(all.slice(i, i + KEYED_TEXT_MAX))!) {
        expect(typeof e.code).toBe("string");
        expect(e.windowsVirtualKeyCode).toBeGreaterThan(0);
      }
    }
  });

  test("text a plain keyboard does not type, or a long paste, stays one insert", () => {
    expect(keyPresses("café")).toBeNull();
    expect(keyPresses("line\nbreak")).toBeNull();
    expect(keyPresses("x".repeat(KEYED_TEXT_MAX + 1))).toBeNull();
    expect(keyPresses("")).toBeNull();
  });
});

describe("typeAsKeys", () => {
  /** Types into a page whose focus leaves the text field when `leaves` says so. */
  async function type(text: string, leaves: (sent: Array<Record<string, unknown>>) => boolean) {
    const sent: Array<Record<string, unknown>> = [];
    const rest = await typeAsKeys(text, async () => {}, async (method, params) => {
      if (method === "Runtime.evaluate") return { result: { value: !leaves(sent) } };
      sent.push(params);
      return {};
    });
    return { rest, keys: sent.map((e) => `${e.type} ${e.key}`) };
  }

  test("all of it goes as keys while a text field holds focus, none of it when none does", async () => {
    expect(await type("a b", () => false)).toEqual({ rest: "", keys: ["keyDown a", "keyUp a", "keyDown  ", "keyUp  ", "keyDown b", "keyUp b"] });
    expect(await type("a b", () => true)).toEqual({ rest: "a b", keys: [] });
  });

  test("keys stop where the page moves focus away, with the rest left over and Shift let go", async () => {
    expect(await type("a b", (sent) => sent.length >= 2)).toEqual({ rest: " b", keys: ["keyDown a", "keyUp a"] });
    expect(await type("aB", (sent) => sent.at(-1)?.key === "Shift")).toEqual({ rest: "B", keys: ["keyDown a", "keyUp a", "rawKeyDown Shift", "keyUp Shift"] });
  });

  test("a page that cannot be asked, or text no keyboard types, gets the plain insert", async () => {
    expect(await typeAsKeys("hi", async () => {}, async () => Promise.reject(new Error("gone")))).toBe("hi");
    expect(await type("café", () => false)).toEqual({ rest: "café", keys: [] });
  });
});

describe("insertText", () => {
  test("a long text sent one character at a time is keys for the first of it, then plain inserts, until typing pauses", async () => {
    let t = 0;
    const sent: string[] = [];
    let calls = 0;
    const h = createHumanInput({ now: () => t, sleep: async (ms) => void (t += Math.max(0, ms)), rand: seeded(), enabled: () => true });
    const send = async (method: string, params: Record<string, unknown>) => {
      calls++;
      t += 5;
      if (method === "Runtime.evaluate") return { result: { value: true } };
      if (method === "Input.insertText" || params.type === "keyDown") sent.push(`${method === "Input.insertText" ? "insert" : "key"} ${params.text}`);
      return {};
    };
    const type = (text: string) => Promise.all([...text].map((ch) => h.insertText("tab", { text: ch }, send)));
    const text = "the quick brown fox jumps over it ".repeat(30);
    await type(text);
    expect(sent.map((s) => s.slice(-1)).join("")).toBe(text);
    const keys = sent.filter((s) => s.startsWith("key")).length;
    expect(keys).toBeGreaterThanOrEqual(KEY_PACED_BURST);
    expect(keys).toBeLessThanOrEqual(KEY_PACED_BURST + 1);
    expect(sent.slice(keys).every((s) => s.startsWith("insert"))).toBe(true);
    expect(calls).toBeLessThanOrEqual(text.length + 3 * keys);

    t += 5_000;
    sent.length = 0;
    await type("hi");
    expect(sent).toEqual(["key h", "key i"]);
  });
});

describe("TEXT_FOCUS_PROBE", () => {
  const probe = (activeElement: unknown) => new Function("document", `return ${TEXT_FOCUS_PROBE}`)({ activeElement });
  const input = (type: string, more = {}) => ({ localName: "input", type, ...more });
  test("true for a field that takes text, through shadow roots and same-origin frames", () => {
    for (const el of [input("text"), input("search"), input("password"), { localName: "textarea" }, { localName: "div", isContentEditable: true }]) {
      expect(probe(el)).toBe(true);
      expect(probe({ localName: "x-box", shadowRoot: { activeElement: el } })).toBe(true);
      expect(probe({ localName: "iframe", contentDocument: { activeElement: el } })).toBe(true);
    }
  });
  test("false for everything a key press would act on instead", () => {
    const crossOrigin = { localName: "iframe", contentDocument: null };
    for (const el of [null, { localName: "body" }, { localName: "button" }, { localName: "select" }, input("checkbox"), input("submit"), input("text", { readOnly: true }), input("text", { disabled: true }), crossOrigin]) {
      expect(probe(el)).toBe(false);
    }
  });
});
