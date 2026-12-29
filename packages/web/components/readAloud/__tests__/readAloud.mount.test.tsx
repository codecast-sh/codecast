import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

const toasts: string[] = [];
mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: (m: string) => toasts.push(m), info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { dictationHost } from "../../../lib/dictation/host";
import { _resetDictationForTests, createDictation } from "@codecast/shared/contracts/dictation";
import { onAndroidBrowser, pickLocalVoice, playClip, sayText, voiceWait } from "../../../lib/readAloud/host";
import { _resetReadAloudForTests, readAloudState, stopReadAloud } from "../../../lib/readAloud/player";
import { ReadAloudButton } from "../ReadAloudButton";
import { ReadAloudRuntime } from "../ReadAloudRuntime";

// Read aloud on the web: the action on a reply, the Stop control, and what
// silences the voice.
// Run: bun test components/readAloud/__tests__/readAloud.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV = "jx7readaloud".padEnd(32, "0"); // 32 chars of [a-z0-9] => isConvexId
const mid = (n: number) => `kx7msg${String(n).padStart(3, "0")}`.padEnd(32, "0");
const FENCE = "`".repeat(3);

let spoken: string[];
/** What each utterance was told to speak with. */
let spokenWith: Array<{ voice: any; lang: string }>;
/** What the browser lists now, and who waits for the list to change. */
let voices: any[];
let voiceListeners: Set<() => void>;
const voice = (name: string, localService: boolean, lang = "en-US", isDefault = false) => ({ name, localService, lang, default: isDefault, voiceURI: name });
const listVoices = (next: any[]) => {
  voices = next;
  for (const fn of [...voiceListeners]) fn();
};
let cancels: number;
let vendorCalls: Array<{ message_id: string; chunk: number }>;
let ended: Array<() => void>;
let clips: Array<{ src: string; ended: () => void; paused: boolean }>;

/** A browser voice that says each utterance until the test ends it. */
function installVoice() {
  (w as any).SpeechSynthesisUtterance = class {
    text: string;
    voice: any = null;
    lang = "";
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  };
  (globalThis as any).SpeechSynthesisUtterance = (w as any).SpeechSynthesisUtterance;
  let current: any = null;
  (w as any).speechSynthesis = {
    getVoices: () => voices,
    addEventListener: (_: string, fn: () => void) => voiceListeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => voiceListeners.delete(fn),
    speak: (u: any) => {
      spoken.push(u.text);
      spokenWith.push({ voice: u.voice, lang: u.lang });
      current = u;
      ended.push(() => u.onend?.());
    },
    cancel: () => {
      cancels++;
      current?.onerror?.({ error: "canceled" });
    },
  };
}

/** An audio element that plays until the test ends it. */
function installAudio() {
  (URL as any).revokeObjectURL = () => {};
  (globalThis as any).Audio = class {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public src: string) {
      const clip = { src, paused: false, ended: () => this.onended?.() };
      clips.push(clip);
    }
    play() {
      return Promise.resolve();
    }
    pause() {
      clips[clips.length - 1]!.paused = true;
    }
  };
}

function fakeConvex(reply: unknown) {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).action = async (_fn: unknown, args: { message_id: string; chunk: number }) => {
    vendorCalls.push(args);
    return reply;
  };
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}
const NO_KEY = { ok: false, reason: "unconfigured", error: "Read aloud is not configured" };

type Msg = { _id: string; role: string; timestamp: number; content?: string };
const reply = (n: number, content: string, timestamp = Date.now() + 10_000 + n): Msg => ({ _id: mid(n), role: "assistant", timestamp, content });

function seed(mode: "on" | null, messages: Msg[], extra: object = {}) {
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Tester", ...(mode ? { read_aloud: mode } : {}) },
    messages: { [CONV]: messages },
    tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${CONV}`, createdAt: 1 }],
    activeTabId: "t1",
    sidePanelSessionId: null,
    call: { ...(useInboxStore.getState() as any).call, phase: "idle" },
    ...extra,
  } as any);
  useInboxStore.getState().setCurrentSession(CONV, "gesture");
}

async function mount(ui: React.ReactElement, client = fakeConvex(NO_KEY)) {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<ConvexProvider client={client}>{ui}</ConvexProvider>));
  return {
    container,
    rerender: (next: React.ReactElement) => act(async () => root.render(<ConvexProvider client={client}>{next}</ConvexProvider>)),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(cond: () => boolean, label: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${label}`);
    await settle(50);
  }
}
const btn = (c: HTMLElement) => c.querySelector("button[aria-label='Read aloud'], button[aria-label='Stop reading']") as HTMLButtonElement | null;
const stopBar = () => w.document.querySelector("[role=status] button[aria-label='Stop reading']") as HTMLButtonElement | null;

beforeEach(() => {
  // A fresh window reports "prerender"; a person is looking at this one.
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
  spoken = [];
  spokenWith = [];
  voices = [voice("Local", true)];
  voiceListeners = new Set();
  // A browser with no local voice is waited for this long: short here.
  voiceWait.ms = 20;
  cancels = 0;
  vendorCalls = [];
  ended = [];
  clips = [];
  toasts.length = 0;
  installVoice();
  installAudio();
});
afterEach(async () => {
  stopReadAloud();
  _resetReadAloudForTests();
  _resetDictationForTests();
  await settle();
  delete (w as any).__dictationTestHost;
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
});

function Surface({ message }: { message: Msg }) {
  return (
    <>
      <ReadAloudButton conversationId={CONV} messageId={message._id} content={message.content} />
      <ReadAloudRuntime />
    </>
  );
}

test("the action is absent while Read aloud is off", async () => {
  const m = reply(1, "All done.");
  seed(null, [m]);
  const ui = await mount(<Surface message={m} />);
  expect(btn(ui.container)).toBeNull();
  await ui.unmount();
}, 30_000);

test("pressing it reads the prose of the message, never its code, then Stop ends it", async () => {
  const m = reply(1, `All done.\n${FENCE}\nrm -rf build\n${FENCE}\nSee [the docs](https://example.com/a/b/c).`);
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  expect(stopBar()).toBeNull();
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "the device voice speaks");
  // No key on the server: the vendor was asked first, then the device voice read it.
  expect(vendorCalls).toEqual([{ message_id: m._id, chunk: 0 }]);
  expect(spoken.join(" ")).toBe("All done. See the docs.");
  expect(spoken.join(" ")).not.toContain("rm -rf");
  // A visible Stop while it plays, on the message and in the window.
  await until(() => !!stopBar(), "the stop control shows");
  expect(btn(ui.container)!.getAttribute("aria-label")).toBe("Stop reading");
  // Stop is a filled square, not an outline.
  expect(stopBar()!.querySelector("svg")!.getAttribute("fill")).toBe("currentColor");
  await act(async () => stopBar()!.click());
  await until(() => !stopBar(), "the stop control goes");
  expect(cancels).toBeGreaterThan(0);
  expect(readAloudState().phase).toBe("idle");
  expect(btn(ui.container)!.getAttribute("aria-label")).toBe("Read aloud");
  await ui.unmount();
}, 30_000);

test("a closing tag mentioned in code as a string: the device voice reads the prose around it and never the command after it", async () => {
  const m = reply(1, `${FENCE}\nconst s = "</think>";\n${FENCE}\n\nThen run it.\n\n${FENCE}sh\nexport DB_PASSWORD=ZEBRA\n${FENCE}`);
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "the device voice speaks");
  expect(spoken.join(" ")).toBe("Then run it.");
  await ui.unmount();
}, 30_000);

// One walk decides where code starts: a closer in a box, a table row, a closing fence line, after an odd backtick or in a span with other words. The device voice says what the walk keeps, and never ZEBRA.
const WALK_ROWS: Array<[name: string, text: string, says: string]> = [
  ["a box with code that has a blank line", `Done.\n\n\`★ Insight ─────────\`\n- Like this:\n${FENCE}ts\nconst a = 1;\n\nconst b = ZEBRA1;\n${FENCE}\n\`─────────\`\n\nAll tests pass.`, "Done. All tests pass."],
  ["a closer in a box", "ZEBRA1 is the reasoning.\n\n★ Insight ─────\nWe should stop.</think>\n─────\n\nThe answer is four.", "The start of this reply was not read. The answer is four."],
  ["a closer glued to a closing fence", `Plan ZEBRA1.\n${FENCE}sh\nls\n${FENCE}</think>\n\nRun this:\n\n${FENCE}sh\nrun ZEBRA2\n${FENCE}\n\nDone.`, "The start of this reply was not read. Run this: Done."],
  ["an odd backtick before the closer", "ZEBRA1 calls `foo\nbar` first.</think>Use `baz` here.", "The start of this reply was not read. Use baz here."],
  ["a span with other words", "Use `cat </think>` then `run ZEBRA1` now.", "The start of this reply was not read."],
];
for (const [name, text, says] of WALK_ROWS) {
  test(`the device voice, ${name}: says what the walk keeps`, async () => {
    const m = reply(1, text);
    seed("on", [m]);
    const ui = await mount(<Surface message={m} />);
    await act(async () => btn(ui.container)!.click());
    await until(() => spoken.length > 0, "the device voice speaks");
    expect(spoken.join(" ")).toBe(says);
    expect(spoken.join(" ")).not.toContain("ZEBRA");
    await ui.unmount();
  }, 30_000);
}

test("a message with nothing to say says so and starts nothing", async () => {
  const m = reply(1, `${FENCE}\nonly code\n${FENCE}`);
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  expect(toasts).toEqual(["Nothing to read in this message"]);
  expect(vendorCalls).toEqual([]);
  expect(spoken).toEqual([]);
  await ui.unmount();
}, 30_000);

test("leaving the conversation stops it, though its pane stays mounted behind another tab", async () => {
  const m = reply(1, "A long enough reply to keep going.");
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "speaking");
  // Another tab comes forward. The conversation's pane is hidden, not unmounted.
  await act(async () =>
    useInboxStore.setState({ tabs: [...useInboxStore.getState().tabs, { id: "t2", title: "Tasks", path: "/tasks", createdAt: 2 }], activeTabId: "t2" } as any),
  );
  await until(() => readAloudState().phase === "idle", "the voice stops with the tab");
  expect(btn(ui.container)).not.toBeNull();
  expect(cancels).toBeGreaterThan(0);
  await ui.unmount();
}, 30_000);

test("moving to another conversation in the same tab stops it", async () => {
  const m = reply(1, "A long enough reply to keep going.");
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "speaking");
  const other = "jx7other".padEnd(32, "0");
  await act(async () => useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${other}`, createdAt: 1 }] } as any));
  await until(() => readAloudState().phase === "idle", "the voice stops with the conversation");
  await ui.unmount();
}, 30_000);

test("starting dictation stops it", async () => {
  const m = reply(1, "Reading this out loud.");
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "speaking");
  (w as any).__dictationTestHost = { open: async () => ({ finish: async () => {}, close: () => {} }) };
  await act(async () => {
    await dictationHost(() => null).open({ onPartial() {}, onUtterance() {}, onFailed() {}, onDropped() {} }, { aborted: false });
  });
  expect(readAloudState().phase).toBe("idle");
  expect(cancels).toBeGreaterThan(0);
  await ui.unmount();
}, 30_000);

test("in a huddle nothing is spoken, and a huddle starting stops it", async () => {
  const m = reply(1, "Reading this out loud.");
  seed("on", [m], { call: { ...(useInboxStore.getState() as any).call, phase: "connected", muted: true } });
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  expect(toasts).toEqual(["Not during a huddle"]);
  expect(spoken).toEqual([]);
  useInboxStore.setState({ call: { ...(useInboxStore.getState() as any).call, phase: "idle" } } as any);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "speaking");
  await act(async () => useInboxStore.setState({ call: { ...(useInboxStore.getState() as any).call, phase: "connecting" } } as any));
  await until(() => readAloudState().phase === "idle", "the huddle silences it");
  await ui.unmount();
}, 30_000);

test("with a key, the vendor voice plays the server's audio and the device voice stays quiet", async () => {
  const m = reply(1, "All done.");
  seed("on", [m]);
  const audio = new Uint8Array([1, 2, 3]).buffer;
  const ui = await mount(<Surface message={m} />, fakeConvex({ ok: true, chunk: 0, chunks: 2, truncated: false, mime: "audio/mpeg", audio }));
  await act(async () => btn(ui.container)!.click());
  await until(() => clips.length > 0, "the first clip plays");
  // The next chunk is already on its way while the first plays.
  await until(() => vendorCalls.length === 2, "the second chunk is fetched");
  expect(vendorCalls.map((c) => c.chunk)).toEqual([0, 1]);
  await act(async () => clips[0]!.ended());
  await until(() => clips.length === 2, "the second clip plays");
  await act(async () => clips[1]!.ended());
  await until(() => !stopBar(), "done");
  expect(spoken).toEqual([]);
  await ui.unmount();
}, 30_000);

test("Stop pauses the clip and drops what was fetched ahead", async () => {
  const m = reply(1, "All done.");
  seed("on", [m]);
  const audio = new Uint8Array([1]).buffer;
  const ui = await mount(<Surface message={m} />, fakeConvex({ ok: true, chunk: 0, chunks: 3, truncated: false, mime: "audio/mpeg", audio }));
  await act(async () => btn(ui.container)!.click());
  await until(() => clips.length === 1, "playing");
  await act(async () => stopBar()!.click());
  await settle(100);
  expect(clips[0]!.paused).toBe(true);
  expect(clips.length).toBe(1);
  expect(stopBar()).toBeNull();
  await ui.unmount();
}, 30_000);

/** A dictation that is open: its microphone has not answered yet. */
function openDictation() {
  const field = { getValue: () => "", getSelection: () => null, setValue() {} };
  const d = createDictation(field as any, { open: () => new Promise(() => {}) } as any, () => {});
  d.start();
  return d;
}

test("an open dictation refuses a press", async () => {
  const old = reply(1, "An old reply from before.", 1);
  seed("on", [old]);
  const ui = await mount(<Surface message={old} />);
  const d = openDictation();
  await act(async () => btn(ui.container)!.click());
  expect(toasts).toEqual(["Not while dictating"]);
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  d.dispose();
  await ui.unmount();
}, 30_000);

test("a clip or a voice that never ends is let go", async () => {
  const clip = playClip(new ArrayBuffer(1), "audio/mpeg", 5);
  await clip.done;
  expect(clips[0]!.paused).toBe(true);
  const before = cancels;
  const talk = sayText("Never ends.", 5);
  await talk.done;
  expect(cancels).toBeGreaterThan(before);
});

test("the browser voice is a local one, set on the utterance, though the default is a remote one", async () => {
  voices = [voice("Remote default", false, "en-US", true), voice("Local", true, "en-GB")];
  const m = reply(1, "All done.");
  seed("on", [m]);
  const ui = await mount(<Surface message={m} />);
  await act(async () => btn(ui.container)!.click());
  await until(() => spoken.length > 0, "the device voice speaks");
  expect(spokenWith).toHaveLength(1);
  expect(spokenWith[0]!.voice.name).toBe("Local");
  expect(spokenWith[0]!.lang).toBe("en-GB");
  await act(async () => stopReadAloud());
  await ui.unmount();
}, 30_000);

test("with only remote voices nothing is spoken and the line says so, on every path to the browser voice", async () => {
  voices = [voice("Remote one", false, "en-US", true), voice("Remote two", false, "de-DE")];
  const m = reply(1, "All done.");
  seed("on", [m]);
  // No key on the server, a team the vendor may not receive from, and a vendor that failed.
  for (const answer of [NO_KEY, { ok: false, reason: "refused", error: "Not available for this team" }, { ok: false, reason: "failed", error: "Read aloud failed" }] as any[]) {
    toasts.length = 0;
    _resetReadAloudForTests();
    const ui = await mount(<Surface message={m} />, fakeConvex(answer));
    await act(async () => btn(ui.container)!.click());
    await until(() => toasts.length > 0, "the line shows");
    expect(toasts).toEqual([answer.reason === "failed" ? "Read aloud failed" : "No voice available here"]);
    expect(spoken).toEqual([]);
    expect(readAloudState().phase).toBe("idle");
    await ui.unmount();
  }
}, 30_000);

test("a browser that lists its voices late is waited for, and a press of Stop while waiting stops the read", async () => {
  voices = [];
  const late = sayText("Hello there.", 60_000, 60_000);
  expect(spoken).toEqual([]);
  listVoices([voice("Remote", false, "en-US", true), voice("Local", true)]);
  expect(spoken).toEqual(["Hello there."]);
  expect(spokenWith[0]!.voice.name).toBe("Local");
  expect(voiceListeners.size).toBe(0);
  late.stop();
  await late.done;

  spoken = [];
  voices = [];
  const stopped = sayText("Never said.", 60_000, 60_000);
  stopped.stop();
  await stopped.done;
  expect(voiceListeners.size).toBe(0);
  listVoices([voice("Local", true)]);
  expect(spoken).toEqual([]);
  // A stop while waiting cancels no utterance: none was started.
  expect(cancels).toBe(1);
}, 30_000);

test("voices that never arrive end in the line for no voice, after a short wait", async () => {
  voices = [];
  const none = sayText("Hello.", 60_000, 5);
  await expect(none.done).rejects.toThrow("No voice available here");
  expect(spoken).toEqual([]);
  expect(voiceListeners.size).toBe(0);
  // Only remote ones are listed, and the wait is over: the same line.
  voices = [];
  const remote = sayText("Hello.", 60_000, 30);
  listVoices([voice("Remote", false)]);
  await expect(remote.done).rejects.toThrow("No voice available here");
  expect(spoken).toEqual([]);
  expect(voiceListeners.size).toBe(0);
}, 30_000);

test("the page's language picks among the local voices, then the default one, then any", async () => {
  const local = [voice("German", true, "de-DE"), voice("English", true, "en-US", true), voice("Russian", true, "ru-RU"), voice("Remote German", false, "de-DE")];
  expect(pickLocalVoice(local as any, ["de-de"])!.name).toBe("German");
  expect(pickLocalVoice(local as any, ["de"])!.name).toBe("German");
  expect(pickLocalVoice(local as any, ["ru"])!.name).toBe("Russian");
  expect(pickLocalVoice(local as any, ["fr", "de"])!.name).toBe("German");
  expect(pickLocalVoice(local as any, ["fr"])!.name).toBe("English");
  expect(pickLocalVoice([local[0], local[2]] as any, ["fr"])!.name).toBe("German");
  expect(pickLocalVoice([voice("Remote", false, "fr-FR", true)] as any, ["fr"])).toBeNull();
  expect(pickLocalVoice([] as any, ["fr"])).toBeNull();
  // Neither the default's flag nor a language match makes a remote voice speak.
  expect(pickLocalVoice([voice("Remote", false, "de-DE", true), voice("Local", true, "en-US")] as any, ["de"])!.name).toBe("Local");
});

test("a browser that lists a remote voice or none first is waited for until a local one comes, up to the limit", async () => {
  voices = [voice("Remote", false, "en-US", true)];
  const late = sayText("Hello there.", 60_000, 60_000);
  expect(spoken).toEqual([]);
  // An empty list, then remote ones, each announced: still waiting.
  listVoices([]);
  listVoices([voice("Remote", false, "en-US", true), voice("Remote two", false, "de-DE")]);
  expect(spoken).toEqual([]);
  expect(voiceListeners.size).toBe(1);
  listVoices([voice("Remote", false, "en-US", true), voice("Local", true, "en-US")]);
  expect(spoken).toEqual(["Hello there."]);
  expect(spokenWith[0]!.voice.name).toBe("Local");
  expect(voiceListeners.size).toBe(0);
  late.stop();
  await late.done;

  // Stop while it still waits for a local one: nothing is said, nothing is cancelled.
  spoken = [];
  voices = [voice("Remote", false)];
  const before = cancels;
  const waiting = sayText("Never said.", 60_000, 60_000);
  waiting.stop();
  await waiting.done;
  expect(voiceListeners.size).toBe(0);
  listVoices([voice("Local", true)]);
  expect(spoken).toEqual([]);
  expect(cancels).toBe(before);
}, 30_000);

test("a voice with no localService at all is not a local one", () => {
  const bare = { name: "Bare", lang: "en-US", default: true, voiceURI: "Bare" };
  expect(pickLocalVoice([bare] as any, ["en"])).toBeNull();
  expect(pickLocalVoice([bare, voice("Local", true, "de-DE")] as any, ["en"])!.name).toBe("Local");
  expect(pickLocalVoice([{ ...bare, localService: undefined }, { ...bare, localService: null }, { ...bare, localService: "true" }] as any, ["en"])).toBeNull();
});

/** The navigator as a browser on Android, a desktop or "Desktop site" mode reports it, for one test. */
function asBrowser(props: { userAgent?: string; platform?: string; uaPlatform?: string | null; touch?: number }, fn: () => void) {
  const nav = globalThis.navigator as any;
  const keys: string[] = [];
  const set = (k: string, v: unknown) => {
    keys.push(k);
    Object.defineProperty(nav, k, { value: v, configurable: true });
  };
  set("userAgent", props.userAgent ?? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36");
  set("platform", props.platform ?? "MacIntel");
  set("userAgentData", props.uaPlatform === null ? undefined : props.uaPlatform ? { platform: props.uaPlatform } : { platform: "macOS" });
  set("maxTouchPoints", props.touch ?? 0);
  try {
    fn();
  } finally {
    // Back to what the window itself reports.
    for (const k of keys) delete nav[k];
  }
}
const ANDROID_UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36";
const DESKTOP_SITE_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36";
const localVoices = [voice("English", true, "en-US", true), voice("German", true, "de-DE")];

test("a browser on Android has no local voice, whatever its voices say, by each signal", () => {
  // A desktop browser keeps its local voices.
  asBrowser({}, () => {
    expect(onAndroidBrowser(localVoices as any)).toBe(false);
    expect(pickLocalVoice(localVoices as any, ["en"])!.name).toBe("English");
  });
  // The client hints platform.
  asBrowser({ uaPlatform: "Android" }, () => {
    expect(onAndroidBrowser(localVoices as any)).toBe(true);
    expect(pickLocalVoice(localVoices as any, ["en"])).toBeNull();
  });
  // The user agent, with no client hints (Firefox, Samsung Internet).
  asBrowser({ userAgent: ANDROID_UA, uaPlatform: null, platform: "MacIntel", touch: 0 }, () => {
    expect(pickLocalVoice(localVoices as any, ["en"])).toBeNull();
  });
  // "Desktop site" hides both behind a Linux platform: a touch screen gives it away.
  asBrowser({ userAgent: DESKTOP_SITE_UA, uaPlatform: "Linux", platform: "Linux x86_64", touch: 5 }, () => {
    expect(onAndroidBrowser(localVoices as any)).toBe(true);
    expect(pickLocalVoice(localVoices as any, ["en"])).toBeNull();
  });
  // ... and so does a voice language written the way Android lists it, with an underscore.
  asBrowser({ userAgent: DESKTOP_SITE_UA, uaPlatform: "Linux", platform: "Linux x86_64", touch: 0 }, () => {
    expect(onAndroidBrowser(localVoices as any)).toBe(false);
    const android = [voice("English United States", true, "en_US", true)];
    expect(onAndroidBrowser(android as any)).toBe(true);
    expect(pickLocalVoice(android as any, ["en"])).toBeNull();
  });
  // A Linux desktop with no touch screen and hyphenated voices is not Android.
  asBrowser({ userAgent: DESKTOP_SITE_UA, uaPlatform: "Linux", platform: "Linux x86_64", touch: 0 }, () => {
    expect(pickLocalVoice(localVoices as any, ["en"])!.name).toBe("English");
  });
});

test("on Android the line is shown at once, on every path to the browser voice, and nothing is waited for or said", async () => {
  voices = [voice("English United States", true, "en_US", true)];
  const m = reply(1, "All done.");
  seed("on", [m]);
  for (const answer of [NO_KEY, { ok: false, reason: "refused", error: "Not available for this team" }, { ok: false, reason: "failed", error: "Read aloud failed" }] as any[]) {
    toasts.length = 0;
    _resetReadAloudForTests();
    const ui = await mount(<Surface message={m} />, fakeConvex(answer));
    await act(async () => btn(ui.container)!.click());
    await until(() => toasts.length > 0, "the line shows");
    expect(toasts).toEqual([answer.reason === "failed" ? "Read aloud failed" : "No voice available here"]);
    expect(spoken).toEqual([]);
    await ui.unmount();
  }
}, 30_000);

test("on Android a read ends without waiting for voices", async () => {
  // A minute's wait, so a read that waited would still be going.
  voices = [voice("English United States", true, "en_US", true)];
  const read = sayText("Hello.", 60_000, 60_000);
  expect(voiceListeners.size).toBe(0);
  await expect(read.done).rejects.toThrow("No voice available here");
  expect(spoken).toEqual([]);
}, 5_000);
