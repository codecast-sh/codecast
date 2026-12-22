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
import { playClip, sayText } from "../../../lib/readAloud/host";
import { _resetReadAloudForTests, readAloudState, stopReadAloud } from "../../../lib/readAloud/player";
import { ReadAloudButton } from "../ReadAloudButton";
import { ReadAloudRuntime } from "../ReadAloudRuntime";

// Read aloud on the web: the action on a reply, the Stop control, new replies
// read once and never as history, and what silences the voice.
// Run: bun test components/readAloud/__tests__/readAloud.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV = "jx7readaloud".padEnd(32, "0"); // 32 chars of [a-z0-9] => isConvexId
const mid = (n: number) => `kx7msg${String(n).padStart(3, "0")}`.padEnd(32, "0");
const FENCE = "`".repeat(3);

let spoken: string[];
let cancels: number;
let vendorCalls: Array<{ message_id: string; chunk: number }>;
let ended: Array<() => void>;
let clips: Array<{ src: string; ended: () => void; paused: boolean }>;

/** A browser voice that says each utterance until the test ends it. */
function installVoice() {
  (w as any).SpeechSynthesisUtterance = class {
    text: string;
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  };
  (globalThis as any).SpeechSynthesisUtterance = (w as any).SpeechSynthesisUtterance;
  let current: any = null;
  (w as any).speechSynthesis = {
    speak: (u: any) => {
      spoken.push(u.text);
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

function seed(mode: "on" | "auto" | null, messages: Msg[], extra: object = {}) {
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
  await act(async () => stopBar()!.click());
  await until(() => !stopBar(), "the stop control goes");
  expect(cancels).toBeGreaterThan(0);
  expect(readAloudState().phase).toBe("idle");
  expect(btn(ui.container)!.getAttribute("aria-label")).toBe("Read aloud");
  await ui.unmount();
}, 30_000);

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

test("new replies: history is never read, a new reply is read once, only while open and visible", async () => {
  const old = reply(1, "An old reply from before.", 1);
  seed("auto", [old]);
  const ui = await mount(<Surface message={old} />);
  await settle(100);
  expect(spoken).toEqual([]);

  // A hidden window reads nothing new.
  Object.defineProperty(w.document, "visibilityState", { value: "hidden", configurable: true });
  const hiddenOne = reply(2, "Arrived while hidden.");
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, hiddenOne] } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);

  // Visible again: the next reply is read, once, and the missed one never is.
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
  const fresh = reply(3, "A fresh reply.");
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, hiddenOne, fresh] } } as any));
  await until(() => spoken.length > 0, "the fresh reply is read");
  expect(spoken).toEqual(["A fresh reply."]);
  // Still the same reply after more store churn: not read again.
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, hiddenOne, { ...fresh }] } } as any));
  await settle(2600);
  expect(spoken).toEqual(["A fresh reply."]);
  await ui.unmount();
}, 30_000);

test("with the second switch off, replies are not read as they arrive", async () => {
  const old = reply(1, "An old reply from before.", 1);
  seed("on", [old]);
  const ui = await mount(<Surface message={old} />);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, reply(2, "Brand new.")] } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);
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

test("the first reply of a conversation with no Read aloud button yet is read", async () => {
  seed("auto", []);
  const ui = await mount(<ReadAloudRuntime />);
  await settle(100);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(1, "The very first reply.")] } } as any));
  await until(() => spoken.length > 0, "the first reply is read");
  expect(spoken).toEqual(["The very first reply."]);
  await ui.unmount();
}, 30_000);

test("while the agent works nothing is read, and when its turn ends only the answer is", async () => {
  seed("auto", [], { sessions: { [CONV]: { _id: CONV, has_pending: true, updated_at: Date.now() } } });
  const ui = await mount(<ReadAloudRuntime />);
  await settle(100);
  const steps = [1, 2, 3].map((n) => reply(n, `Checking file number ${n}.`));
  await act(async () => useInboxStore.setState({ messages: { [CONV]: steps } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);
  const answer = reply(4, "All done, the tests pass.");
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [...steps, answer] }, sessions: { [CONV]: { _id: CONV, has_pending: false, agent_status: "idle", last_role_is_user: false, updated_at: Date.now() } } } as any));
  await until(() => spoken.length > 0, "the answer is read");
  await settle(2600);
  expect(spoken).toEqual(["All done, the tests pass."]);
  await ui.unmount();
}, 30_000);

/** A dictation that is open: its microphone has not answered yet. */
function openDictation() {
  const field = { getValue: () => "", getSelection: () => null, setValue() {} };
  const d = createDictation(field as any, { open: () => new Promise(() => {}) } as any, () => {});
  d.start();
  return d;
}

test("an open dictation refuses a press and hears no new reply", async () => {
  const old = reply(1, "An old reply from before.", 1);
  seed("auto", [old]);
  const ui = await mount(<Surface message={old} />);
  const d = openDictation();
  await act(async () => btn(ui.container)!.click());
  expect(toasts).toEqual(["Not while dictating"]);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, reply(2, "Arrived mid dictation.")] } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  d.dispose();
  await ui.unmount();
}, 30_000);

test("sound the browser refuses says so once and new replies wait for a press", async () => {
  (globalThis as any).Audio = class {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public src: string) {}
    play() {
      return Promise.reject(Object.assign(new Error("play() failed because the user didn't interact with the document first"), { name: "NotAllowedError" }));
    }
    pause() {}
  };
  const old = reply(1, "An old reply from before.", 1);
  seed("auto", [old]);
  const audio = new Uint8Array([1]).buffer;
  const ui = await mount(<Surface message={old} />, fakeConvex({ ok: true, chunk: 0, chunks: 1, truncated: false, mime: "audio/mpeg", audio }));
  await settle(100);
  const first = reply(2, "A reply the browser will not play.");
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, first] } } as any));
  await until(() => toasts.length > 0, "the plain line is shown");
  expect(toasts).toEqual(["Press Read aloud once to allow sound"]);
  expect(vendorCalls).toHaveLength(1);
  // The next reply is not even asked for: nothing is paid for sound that cannot play.
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, first, reply(3, "A second reply.")] } } as any));
  await settle(2600);
  expect(vendorCalls).toHaveLength(1);
  expect(toasts).toHaveLength(1);
  await ui.unmount();
}, 30_000);

test("a clip or a voice that never ends is let go", async () => {
  const clip = playClip(new ArrayBuffer(1), "audio/mpeg", 5);
  await clip.done;
  expect(clips[0]!.paused).toBe(true);
  const before = cancels;
  const voice = sayText("Never ends.", 5);
  await voice.done;
  expect(cancels).toBeGreaterThan(before);
});
