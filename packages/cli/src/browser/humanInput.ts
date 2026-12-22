/**
 * Human-like pointer, key and page-load timing for what reaches the human's
 * Chrome.
 *
 * CDP input teleports: one mouseMoved straight to the exact centre of the
 * target, then a press and release a millisecond apart, and keys as fast as
 * the socket carries them. Behavioural bot detection (reCAPTCHA v3,
 * Cloudflare, DataDome, HUMAN, Amazon's own checkpoint) scores exactly that,
 * and the human's own Chrome carries their accounts, so a flagged session
 * costs them. This module sits in front of each Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent and first sends what a hand would have: a curved,
 * eased path from where the pointer last was (a cubic Bezier bowed to one
 * side, minimum-jerk velocity, ~60-120 Hz samples, a little tremor, an
 * occasional overshoot), timed by distance (Fitts' law); a brief settle before
 * pressing, a 60-140 ms press, and 30-110 ms between keys. The caller's own
 * event then goes out with its semantics untouched; only its x/y move a pixel
 * or two off dead centre.
 *
 * Page loads are the other half. An agent that loads a dozen search URLs on
 * one site in a minute looks like a scraper however its clicks move (Amazon
 * put up its "I am human" check after two such loads on a tab whose clicks
 * were already paced). So `beforeNavigate` lets a couple of loads on a site go
 * at once and spaces the rest NAV_GAP_MS apart, per site across every tab.
 *
 * The model is OpenCode browse's (execute/human-input.ts), which runs in its
 * relay the same way: here it is called by the bridge host for the real
 * Chrome (bridge/host.ts). The managed clone, through the engine or the
 * built-in driver, is unaffected, so nothing slows that path.
 *
 * On by default, since everything it paces lands in the human's Chrome; it
 * costs well under a second a click. The shared config's
 * `browser.human_input: false` turns it off for the machine, and
 * `CAST_BROWSER_HUMAN_INPUT` (1/on or 0/off) decides for a process. Even on,
 * only the first KEY_PACED_BURST keys of a burst are paced, and text past them
 * goes in as the plain inserts it was sent as, so a long `type` costs a few
 * seconds more, never a gap or extra round trips per character.
 */

import { getDomain } from "tldts";
import { readSharedConfig } from "../config/sharedConfig.js";
import { defaultConfigDir } from "../config/configDir.js";

export type Point = { x: number; y: number };
export type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** Whether input to the human's Chrome is paced: the env override when set,
 *  else the machine setting, else on. */
export function humanInputEnabled(env: NodeJS.ProcessEnv = process.env, setting: () => boolean | undefined = machineSetting): boolean {
  const v = env.CAST_BROWSER_HUMAN_INPUT?.trim();
  if (v) return !/^(0|false|off|no)$/i.test(v);
  return setting() ?? true;
}

let cached: { at: number; value: boolean | undefined } | null = null;
/** Read at most every few seconds: the bridge host is long-lived and input is frequent. */
function machineSetting(): boolean | undefined {
  if (cached && Date.now() - cached.at < 5_000) return cached.value;
  let value: boolean | undefined;
  try {
    const v = readSharedConfig(defaultConfigDir()).browser?.human_input;
    value = typeof v === "boolean" ? v : undefined;
  } catch {
    value = undefined;
  }
  cached = { at: Date.now(), value };
  return value;
}

type Rand = () => number;
const between = (rand: Rand, min: number, max: number) => min + rand() * (max - min);
/** Normal-ish noise (sum of uniforms), mean 0. */
const noise = (rand: Rand, scale: number) => (rand() + rand() + rand() - 1.5) * scale;
/** Minimum-jerk position profile: slow start, fast middle, slow arrival. */
const minimumJerk = (t: number) => t * t * t * (10 - 15 * t + 6 * t * t);

function bezier(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
}

/** Longest a single movement takes, whatever the distance. */
export const MAX_MOVE_MS = 1100;

/** Points (each with the delay before it) for one movement from `from` to
 *  `to`, ending just short of `to`: the caller's own event lands there. */
export function trajectory(from: Point, to: Point, rand: Rand = Math.random): Array<{ point: Point; delay: number }> {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return [];
  // Fitts' law with a ~40px target, plus personal variation.
  const duration = Math.min(MAX_MOVE_MS, (90 + 110 * Math.log2(distance / 40 + 1)) * between(rand, 0.85, 1.25));
  // Bow the path to one side, never past ~18% of the distance.
  const normal = { x: -dy / distance, y: dx / distance };
  const bow = (rand() < 0.5 ? -1 : 1) * between(rand, 0.04, 0.18) * distance;
  const c1 = { x: from.x + dx * between(rand, 0.2, 0.35) + normal.x * bow, y: from.y + dy * between(rand, 0.2, 0.35) + normal.y * bow };
  const c2 = { x: from.x + dx * between(rand, 0.65, 0.8) + normal.x * bow * 0.6, y: from.y + dy * between(rand, 0.65, 0.8) + normal.y * bow * 0.6 };
  // Long moves sometimes overshoot slightly and come back.
  const overshoot = distance > 250 && rand() < 0.25;
  const end = overshoot ? { x: to.x + (dx / distance) * between(rand, 4, 12), y: to.y + (dy / distance) * between(rand, 4, 12) } : to;
  const points: Array<{ point: Point; delay: number }> = [];
  let elapsed = 0;
  while (elapsed < duration) {
    const step = between(rand, 8, 17);
    elapsed = Math.min(duration, elapsed + step);
    const s = minimumJerk(elapsed / duration);
    const p = bezier(from, c1, c2, end, s);
    // Tremor fades as the hand settles on the target.
    const tremor = (1 - s) * 0.9;
    points.push({ point: { x: p.x + noise(rand, tremor), y: p.y + noise(rand, tremor) }, delay: step });
  }
  if (overshoot) {
    const back = Math.max(3, Math.round(between(rand, 4, 7)));
    for (let i = 1; i <= back; i++) {
      const s = minimumJerk(i / back);
      points.push({ point: { x: end.x + (to.x - end.x) * s, y: end.y + (to.y - end.y) * s }, delay: between(rand, 10, 18) });
    }
  }
  points.pop();
  return points.map(({ point, delay }) => ({ point: { x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 }, delay }));
}

/** Keep a pointer on screen: never negative, inside the viewport when known. */
export function clampPoint(p: Point, bounds?: { width: number; height: number }): Point {
  const clamp = (v: number, max: number | undefined) => Math.min(Math.max(v, 0), max === undefined ? Infinity : Math.max(0, max - 1));
  return { x: clamp(p.x, bounds?.width), y: clamp(p.y, bounds?.height) };
}

export const PRESS_MS: [number, number] = [60, 140];
export const SETTLE_MS: [number, number] = [45, 130];
export const KEY_GAP_MS: [number, number] = [30, 110];
/** Keys closer together than this are one burst. */
const BURST_GAP_MS = 1_000;
/** Keys paced per burst; the rest go out at socket speed, typed text among
 *  them as plain inserts. Bot scoring reads the first keystrokes of a field. */
export const KEY_PACED_BURST = 40;
/** Page loads on one site that go at once within NAV_WINDOW_MS; later ones wait for NAV_GAP_MS. */
export const NAV_FREE = 2;
export const NAV_WINDOW_MS = 60_000;
export const NAV_GAP_MS: [number, number] = [4_000, 8_000];

/** Longest text `keyPresses` turns into key events; longer text goes in as one insert. */
export const KEYED_TEXT_MAX = 80;

/**
 * Set on an Input command that must reach Chrome exactly as sent, at once: a
 * person's own hand, steering the tab from the live view (watchSource.ts), and
 * a secret, whose origin and focus were checked just before, so a key stream
 * lasting seconds would let a page move focus or navigate mid-value. The host
 * strips the flag and paces and rewrites nothing; Chrome ignores unknown
 * params, so the same call works unchanged against a browser with no host in
 * front of it.
 */
export const AS_SENT = "castAsSent";

/** A US keyboard's physical key for each punctuation character: [code, keyCode, shifted]. */
const PUNCTUATION: Record<string, [string, number, boolean]> = {};
for (const [plain, shifted, code, vk] of [
  ["`", "~", "Backquote", 192], ["-", "_", "Minus", 189], ["=", "+", "Equal", 187], ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220], [";", ":", "Semicolon", 186], ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188], [".", ">", "Period", 190], ["/", "?", "Slash", 191],
] as const) {
  PUNCTUATION[plain] = [code, vk, false];
  PUNCTUATION[shifted] = [code, vk, true];
}
")!@#$%^&*(".split("").forEach((ch, digit) => (PUNCTUATION[ch] = [`Digit${digit}`, 48 + digit, true]));

const SHIFT = { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 };

/**
 * The key presses that type `text` the way a US keyboard would, for
 * Input.insertText: that command fires an input event with no keydown or
 * keyup, which a page scoring its search box sees as text arriving from
 * nowhere. Each character gets its physical key's code and keyCode, and a
 * shifted one is wrapped in a real Shift press. Null for text such a keyboard
 * does not type (beyond printable ASCII, or longer than KEYED_TEXT_MAX), which
 * stays one insert.
 */
export function keyPresses(text: string): Array<Record<string, unknown>> | null {
  if (!text || text.length > KEYED_TEXT_MAX || !/^[\x20-\x7e]+$/.test(text)) return null;
  const events: Array<Record<string, unknown>> = [];
  for (const ch of text) {
    let code: string;
    let vk: number;
    let shifted: boolean;
    if (/[a-z]/i.test(ch)) [code, vk, shifted] = [`Key${ch.toUpperCase()}`, ch.toUpperCase().charCodeAt(0), ch !== ch.toLowerCase()];
    else if (/[0-9]/.test(ch)) [code, vk, shifted] = [`Digit${ch}`, ch.charCodeAt(0), false];
    else if (ch === " ") [code, vk, shifted] = ["Space", 32, false];
    else [code, vk, shifted] = PUNCTUATION[ch];
    const key = { key: ch, code, windowsVirtualKeyCode: vk, ...(shifted ? { modifiers: 8 } : {}) };
    if (shifted) events.push({ type: "rawKeyDown", ...SHIFT, modifiers: 8 });
    events.push({ type: "keyDown", ...key, text: ch });
    events.push({ type: "keyUp", ...key });
    if (shifted) events.push({ type: "keyUp", ...SHIFT });
  }
  return events;
}

/**
 * Whether a field that takes typed text has focus, looked for through shadow
 * roots and same-origin frames. Another origin's frame cannot be read, so it
 * answers false.
 */
export const TEXT_FOCUS_PROBE = `(() => {
  let el = document.activeElement;
  for (;;) {
    let inner = el?.shadowRoot?.activeElement;
    try { inner ??= el?.contentDocument?.activeElement; } catch {}
    if (!inner) break;
    el = inner;
  }
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.disabled || el.readOnly) return false;
  return el.localName === "textarea" || (el.localName === "input" && ["text", "search", "url", "tel", "email", "password", "number"].includes(el.type));
})()`;

/**
 * Types `text` as key presses and returns what is left of it for a plain
 * insert. A key press reaches whatever has focus: outside a text field it
 * fires the page's shortcuts, and a space clicks the focused button, where an
 * insert does nothing. So each press goes out only while a text field has
 * focus, and the text from there on (all of it, when none had focus to begin
 * with, or a keyboard does not type it) is the caller's to insert.
 */
export async function typeAsKeys(text: string, pace: (key: Record<string, unknown>) => Promise<void>, send: Send): Promise<string> {
  const inTextField = async () => {
    const r = (await send("Runtime.evaluate", { expression: TEXT_FOCUS_PROBE, returnByValue: true }).catch(() => null)) as { result?: { value?: unknown } } | null;
    return r?.result?.value === true;
  };
  const events = keyPresses(text);
  if (!events) return text;
  let typed = 0;
  let shiftDown = false;
  for (const e of events) {
    await pace(e);
    // Asked after the pause, right before the press: the page may have moved focus since the last one.
    if (e.type !== "keyUp" && !(await inTextField())) {
      if (shiftDown) await send("Input.dispatchKeyEvent", { type: "keyUp", ...SHIFT });
      return text.slice(typed);
    }
    await send("Input.dispatchKeyEvent", e);
    if (e.type === "keyDown") typed++;
    if (e.key === "Shift") shiftDown = e.type === "rawKeyDown";
  }
  return "";
}

/** The site a page load counts against (amazon.com for www.amazon.com), or
 *  null for what no bot check scores: a local or private address, a non-web URL. */
export function navSite(url: string): string | null {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    host = u.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.startsWith("[")) return null;
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)) return null;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

interface TabState {
  pointer?: Point;
  aim?: Point & { dx: number; dy: number };
  arrivedAt: number;
  pressedAt?: number;
  lastKeyAt?: number;
  burst: number;
  queue: Promise<void>;
}

export interface HumanInputDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  rand?: Rand;
  enabled?: () => boolean;
}

const PACED = new Set(["Input.dispatchMouseEvent", "Input.dispatchKeyEvent"]);

/**
 * One pacer, holding each tab's pointer and key clock. `beforeInput` runs
 * before an input command is forwarded: it sends the movement leading up to
 * it, waits out the press or key timing, and adjusts the command's own x/y in
 * place. Commands for one tab run in order, so a press waits for the movement
 * before it.
 */
export function createHumanInput(deps: HumanInputDeps = {}) {
  const sleep = deps.sleep ?? ((ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve()));
  const now = deps.now ?? Date.now;
  const rand = deps.rand ?? Math.random;
  const enabled = deps.enabled ?? (() => humanInputEnabled());
  /** Recent page loads per site, oldest first. */
  const loads = new Map<string, number[]>();
  const tabs = new Map<string | number, TabState>();
  const state = (key: string | number): TabState => {
    let t = tabs.get(key);
    if (!t) tabs.set(key, (t = { arrivedAt: 0, burst: 0, queue: Promise.resolve() }));
    return t;
  };

  /** Send one sample and wait until the next is due: for the sample to land,
   *  never past its gap (Chrome can hold a background tab's input reply for
   *  a frame, which would turn a 30-sample move into a 30-second one). */
  const pace = async (gap: number, sample: () => Promise<unknown>) => {
    const sent = now();
    await Promise.race([sample().catch(() => undefined), sleep(gap)]);
    await sleep(gap - (now() - sent));
  };

  const viewport = async (send: Send) => {
    const m = (await send("Page.getLayoutMetrics", {}).catch(() => undefined)) as
      | { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } }
      | undefined;
    const w = m?.cssLayoutViewport?.clientWidth;
    const h = m?.cssLayoutViewport?.clientHeight;
    return typeof w === "number" && typeof h === "number" && w > 0 && h > 0 ? { width: w, height: h } : undefined;
  };

  const travel = async (tab: TabState, to: Point, params: Record<string, unknown>, send: Send) => {
    // The first movement on a page starts somewhere plausible inside the viewport, not the corner.
    const bounds = tab.pointer ? undefined : await viewport(send);
    const from = clampPoint(tab.pointer ?? { x: to.x + between(rand, -260, 260), y: to.y + between(rand, -180, 180) }, bounds);
    for (const { point, delay } of trajectory(from, to, rand)) {
      const p = clampPoint(point, bounds);
      await pace(delay, () =>
        send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: p.x,
          y: p.y,
          ...(typeof params.buttons === "number" ? { buttons: params.buttons } : {}),
          ...(typeof params.modifiers === "number" ? { modifiers: params.modifiers } : {}),
        }),
      );
    }
    tab.arrivedAt = now();
  };

  const paceMouse = async (tab: TabState, params: Record<string, unknown>, send: Send) => {
    const type = params.type;
    if (typeof params.x !== "number" || typeof params.y !== "number" || type === "mouseWheel") return;
    // People land a few pixels off centre, the same way for the move, press and release on one target.
    if (!tab.aim || Math.hypot(tab.aim.x - params.x, tab.aim.y - params.y) >= 1) {
      tab.aim = { x: params.x, y: params.y, dx: noise(rand, 2.2), dy: noise(rand, 1.6) };
    }
    const x = Math.round((params.x + tab.aim.dx) * 10) / 10;
    const y = Math.round((params.y + tab.aim.dy) * 10) / 10;
    params.x = x;
    params.y = y;
    const far = !tab.pointer || Math.hypot(tab.pointer.x - x, tab.pointer.y - y) >= 2;
    if (type === "mouseMoved" || ((type === "mousePressed" || type === "mouseReleased") && far)) await travel(tab, { x, y }, params, send);
    if (type === "mousePressed") {
      await sleep(between(rand, ...SETTLE_MS) - (now() - tab.arrivedAt));
      tab.pressedAt = now();
    }
    if (type === "mouseReleased" && tab.pressedAt !== undefined) {
      await sleep(between(rand, ...PRESS_MS) - (now() - tab.pressedAt));
      tab.pressedAt = undefined;
    }
    tab.pointer = { x, y };
  };

  const paceKey = async (tab: TabState, params: Record<string, unknown>) => {
    if (params.type !== "keyDown" && params.type !== "rawKeyDown" && params.type !== "char") return;
    if (params.type === "char") return; // part of the keyDown before it
    const since = tab.lastKeyAt === undefined ? Infinity : now() - tab.lastKeyAt;
    tab.burst = since < BURST_GAP_MS ? tab.burst + 1 : 0;
    if (since < BURST_GAP_MS && tab.burst < KEY_PACED_BURST) await sleep(between(rand, ...KEY_GAP_MS) - since);
    tab.lastKeyAt = now();
  };

  return {
    beforeInput(tabKey: string | number, method: string, params: Record<string, unknown>, send: Send): Promise<void> {
      if (!PACED.has(method) || !params || !enabled()) return Promise.resolve();
      const tab = state(tabKey);
      const run = tab.queue.then(() => (method === "Input.dispatchKeyEvent" ? paceKey(tab, params) : paceMouse(tab, params, send)));
      tab.queue = run.catch(() => undefined);
      return run;
    },
    /**
     * Sends an Input.insertText, as key presses where typeAsKeys can. It holds
     * the tab's queue until the whole text is in, so a second text or a key
     * sent meanwhile lands after it rather than in the middle.
     */
    insertText(tabKey: string | number, params: Record<string, unknown>, send: Send): Promise<unknown> {
      const tab = state(tabKey);
      const run = tab.queue.then(async () => {
        const text = String(params.text ?? "");
        // The engine behind `cast browser type` sends a text one character at a time, so its length shows only in the tab's run of keys.
        const longRun = tab.burst >= KEY_PACED_BURST && tab.lastKeyAt !== undefined && now() - tab.lastKeyAt < BURST_GAP_MS;
        if (longRun) tab.lastKeyAt = now();
        const rest = longRun ? text : await typeAsKeys(text, (k) => paceKey(tab, k), send);
        return rest || !text ? send("Input.insertText", { ...params, text: rest }) : {};
      });
      tab.queue = run.then(() => undefined, () => undefined);
      return run;
    },
    /** Waits out the spacing before a page load on `url`, then counts it. */
    async beforeNavigate(url: string): Promise<void> {
      const site = navSite(url);
      if (!site || !enabled()) return;
      // The slot is taken before waiting, so loads from several tabs queue up rather than all reading the same gap.
      const recent = (loads.get(site) ?? []).filter((at) => now() - at < NAV_WINDOW_MS);
      // Capped at one full gap from now, so a crowd of tabs never holds one load past
      // the 30 s a CDP client waits for its reply.
      const at = recent.length >= NAV_FREE ? Math.min(now() + NAV_GAP_MS[1], Math.max(now(), recent[recent.length - 1] + between(rand, ...NAV_GAP_MS))) : now();
      loads.set(site, [...recent, at].slice(-NAV_FREE));
      await sleep(at - now());
    },
    forget(tabKey: string | number): void {
      tabs.delete(tabKey);
    },
  };
}

/** The process-wide pacer: the bridge host's relay and the built-in driver share it. */
export const humanInput = createHumanInput();
