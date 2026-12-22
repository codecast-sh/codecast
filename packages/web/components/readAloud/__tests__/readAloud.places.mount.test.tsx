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
import { _resetReadAloudForTests, enqueueReadAloud, readAloudState, startReadAloud, stopReadAloud } from "../../../lib/readAloud/player";
import { holdsMicrophoneWhile } from "../../../lib/dictation/crossWindow";
import { applyVoiceMirror } from "../../../lib/calls/walkie";
import { installWindowRoleTracker } from "../../../lib/desktop";
import { leavesOf } from "../../../store/stageSplit";
import { ReadAloudButton } from "../ReadAloudButton";
import { ReadAloudRuntime } from "../ReadAloudRuntime";

// Read aloud on the web, where a read belongs and what silences it: every pane
// of a split tab, a press in a surface outside the open conversations, the
// session rail, open microphones, and the voice shared across windows.
// Run: bun test --isolate components/readAloud/__tests__/readAloud.places.mount.test.tsx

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
    sessions: {},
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

const OTHER = "jx7other".padEnd(32, "0");

/** A message as a surface draws it: the block carries its own marker, the button sits inside. */
function Block({ conversationId, message, hidden }: { conversationId: string; message: Msg; hidden?: boolean }) {
  return (
    <div data-cc-message="assistant" id={`msg-${message._id}`} style={hidden ? { display: "none" } : undefined}>
      <ReadAloudButton conversationId={conversationId} messageId={message._id} content={message.content} />
    </div>
  );
}
const st = () => useInboxStore.getState();

const LONG = "A reply long enough to keep going for a while.";
const pressed = (ui: { container: HTMLElement }) => act(async () => btn(ui.container)!.click());

test("the session rail's highlight keeps nothing playing: read on A with the rail open on A, go to B", async () => {
  const m = reply(1, LONG);
  seed("on", [m], { sidePanelSessionId: CONV });
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  await block.unmount();
  await act(async () => {
    useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${OTHER}`, createdAt: 1 }] } as any);
    useInboxStore.getState().setCurrentSession(OTHER, "gesture");
  });
  await until(() => readAloudState().phase === "idle", "the voice leaves with A");
  await runtime.unmount();
}, 30_000);

test("split view: a press in a pane plays, focus moving between the panes goes on, and closing the pane stops it", async () => {
  const m = reply(1, LONG);
  seed("on", [], { messages: { [CONV]: [], [OTHER]: [m] } });
  const runtime = await mount(<ReadAloudRuntime />);
  await act(async () => void st().stageInsertLeaf("root" as any, "right" as any, `/conversation/${OTHER}`, { focus: false }));
  const leaves = leavesOf(st().tabs[0]!.layout);
  expect(leaves.length).toBe(2);
  const second = leaves.find((l) => l.path === `/conversation/${OTHER}`)!;
  await act(async () => st().stageFocusLeaf(second.id));
  const block = await mount(<Block conversationId={OTHER} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking in the second pane");
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  // Focus moves to the first pane. Both are on screen: the voice goes on.
  await act(async () => st().stageFocusLeaf(leaves.find((l) => l.id !== second.id)!.id));
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  expect(cancels).toBe(0);
  // The pane is closed: its message is gone and the voice with it.
  await block.unmount();
  await act(async () => st().stageCloseLeaf(second.id));
  await until(() => readAloudState().phase === "idle", "the voice leaves with the pane");
  await runtime.unmount();
}, 30_000);

test("a press in a surface outside the open conversation (a task page's thread) reads while that surface is shown", async () => {
  const m = reply(1, LONG);
  seed("on", [m], { tabs: [{ id: "t1", title: "Task", path: "/tasks/ct-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  await block.unmount();
  await until(() => readAloudState().phase === "idle", "closing the thread stops it");
  await runtime.unmount();
}, 30_000);

test("a press in a dismissed peek reads, and stops when the peek is hidden", async () => {
  const m = reply(1, LONG);
  seed("on", [m], { tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${OTHER}`, createdAt: 1 }], viewingDismissedId: CONV });
  useInboxStore.getState().setCurrentSession(OTHER, "gesture");
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  await block.rerender(<Block conversationId={CONV} message={m} hidden />);
  await until(() => readAloudState().phase === "idle", "hiding the peek stops it");
  await runtime.unmount();
  await block.unmount();
}, 30_000);

test("a message's context menu reads for the message it was opened on", async () => {
  const m = reply(1, LONG);
  seed("on", [m], { tabs: [{ id: "t1", title: "Task", path: "/tasks/ct-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  const { toggleReadAloud } = await import("../../../lib/readAloud/useReadAloud");
  // The menu item is drawn in a portal and passes no element: the message is found by its id.
  await act(async () => toggleReadAloud({ conversationId: CONV, messageId: m._id, content: m.content, playing: false }));
  await until(() => spoken.length > 0, "speaking");
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  await block.unmount();
  await until(() => readAloudState().phase === "idle", "the message going away stops it");
  await runtime.unmount();
}, 30_000);

test("the playing message is judged by its own conversation, not the last reply queued", async () => {
  const m = reply(1, LONG);
  seed("on", [], { messages: { [CONV]: [], [OTHER]: [m] } });
  const runtime = await mount(<ReadAloudRuntime />);
  await act(async () => void st().stageInsertLeaf("root" as any, "right" as any, `/conversation/${OTHER}`, { focus: false }));
  const second = leavesOf(st().tabs[0]!.layout).find((l) => l.path === `/conversation/${OTHER}`)!;
  await act(async () => {
    startReadAloud({ conversationId: OTHER, messageId: m._id, text: LONG });
  });
  await until(() => spoken.length > 0, "speaking");
  await act(async () => enqueueReadAloud({ conversationId: CONV, messageId: mid(9), text: "A reply of the focused conversation." }));
  await act(async () => st().stageCloseLeaf(second.id));
  await until(() => readAloudState().phase === "idle", "the first message's conversation is gone");
  expect(spoken).toEqual([LONG]);
  await runtime.unmount();
}, 30_000);

function recordingHere() {
  const mic = { on: true };
  holdsMicrophoneWhile(() => (mic.on ? "A recording is using the mic" : null));
  return mic;
}

test("a room recording in this window refuses a press and hears no new reply", async () => {
  const mic = recordingHere();
  const old = reply(1, "An old reply from before.", 1);
  seed("auto", [old]);
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={old} />);
  await pressed(block);
  expect(toasts).toEqual(["Not while the microphone is in use"]);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [old, reply(2, "Arrived mid recording.")] } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  mic.on = false;
  await block.unmount();
  await runtime.unmount();
}, 30_000);

test("another window that records refuses a press, and one that starts to dictate or record stops the read", async () => {
  const peer = new BroadcastChannel("codecast.dictation");
  let busy = true;
  peer.onmessage = (e) => {
    if (e.data?.ask && busy) peer.postMessage({ answer: e.data.ask, busy: "A recording is using the mic" });
  };
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => toasts.length > 0, "the refusal");
  expect(toasts).toEqual(["Not while the microphone is in use"]);
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  busy = false;
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  // The other window opens its microphone: the read here ends.
  peer.postMessage("finish");
  await until(() => readAloudState().phase === "idle", "the voice stops");
  peer.close();
  await block.unmount();
  await runtime.unmount();
}, 30_000);

test("a huddle that starts in the desktop voice host window stops the read", async () => {
  let roleCb: ((r: { leader: boolean; voiceWindow: boolean }) => void) | undefined;
  (w as any).__CODECAST_ELECTRON__ = { onWindowRole: (cb: typeof roleCb) => ((roleCb = cb), () => {}) };
  installWindowRoleTracker();
  roleCb?.({ leader: true, voiceWindow: true });
  const mirror = (phase: string) => applyVoiceMirror({ walkie: { phase: "idle" }, call: { roomKey: "r", phase, muted: false } } as any);
  mirror("idle");
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  await act(async () => mirror("connected"));
  await until(() => readAloudState().phase === "idle", "the huddle silences it");
  await act(async () => mirror("idle"));
  roleCb?.({ leader: true, voiceWindow: false });
  delete (w as any).__CODECAST_ELECTRON__;
  await block.unmount();
  await runtime.unmount();
}, 30_000);

test("a hold-to-talk voice message stops the read and refuses a press", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  const sending = { channelId: "c", roomKey: "r", clientId: "x", messageId: null, startedAt: 1, live: true };
  await act(async () => applyVoiceMirror({ walkie: { sending }, call: null } as any));
  await until(() => readAloudState().phase === "idle", "the voice message silences it");
  await pressed(block);
  expect(toasts).toEqual(["Not while the microphone is in use"]);
  await act(async () => applyVoiceMirror({ walkie: { sending: null }, call: null } as any));
  await block.unmount();
  await runtime.unmount();
}, 30_000);

test("a new reply never takes the voice from a read another window's press is playing", async () => {
  const peer = new BroadcastChannel("codecast.readAloud");
  const got: unknown[] = [];
  peer.onmessage = (e) => got.push(e.data);
  seed("auto", []);
  const runtime = await mount(<ReadAloudRuntime />);
  await settle(50);
  // Another window's press is playing.
  peer.postMessage({ claim: "peer-window" });
  await settle(50);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Arrived while another window reads.")] } } as any));
  await settle(1800);
  await settle(1800);
  expect(spoken).toEqual([]);
  expect(got).toEqual([]);
  // It ended: replies are read again, and a reply claims nothing.
  peer.postMessage({ release: "peer-window" });
  await settle(50);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Arrived while another window reads."), reply(6, "Arrived after it ended.")] } } as any));
  await until(() => spoken.length > 0, "the next reply is read", 12_000);
  expect(spoken).toEqual(["Arrived after it ended."]);
  expect(got).toEqual([]);
  peer.close();
  await runtime.unmount();
}, 40_000);

test("a press takes the voice from the other windows and gives it back when it ends", async () => {
  const peer = new BroadcastChannel("codecast.readAloud");
  const got: Array<{ claim?: string; release?: string }> = [];
  peer.onmessage = (e) => got.push(e.data);
  const m = reply(1, "Short.");
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const block = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(block);
  await until(() => spoken.length > 0, "speaking");
  await until(() => got.some((g) => g.claim), "the claim");
  await act(async () => { for (const e of ended.splice(0)) e(); });
  await until(() => got.some((g) => g.release), "the release");
  peer.close();
  await block.unmount();
  await runtime.unmount();
}, 30_000);

test("at the day's limit a press is read by the browser voice and says so, and a new reply is not read", async () => {
  const limited = { ok: false, reason: "limited", error: "Read aloud limit reached for today" };
  const m = reply(1, "Press this one.");
  seed("auto", [m]);
  const runtime = await mount(<ReadAloudRuntime />, fakeConvex(limited));
  const block = await mount(<Block conversationId={CONV} message={m} />, fakeConvex(limited));
  await pressed(block);
  await until(() => spoken.length > 0, "the browser voice reads the press");
  expect(spoken).toEqual(["Press this one."]);
  await until(() => toasts.includes("Read aloud limit reached for today"), "the limit is said");
  await act(async () => { for (const e of ended.splice(0)) e(); });
  await until(() => readAloudState().phase === "idle", "done");
  spoken.length = 0;
  toasts.length = 0;
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [m, reply(2, "A new reply at the limit.")] } } as any));
  await until(() => vendorCalls.length === 2, "the new reply asks the vendor");
  await settle(300);
  expect(spoken).toEqual([]);
  expect(toasts).toEqual([]);
  await block.unmount();
  await runtime.unmount();
}, 40_000);

const sessionRow = (o: object) => ({ _id: CONV, message_count: 5, updated_at: Date.now(), last_heartbeat: Date.now(), agent_type: "claude_code", status: "active", last_role_is_user: false, agent_status: "idle", agent_status_updated_at: Date.now(), ...o });

test("a daemon session that just went idle is not finished: the narration line is not read, the final answer is", async () => {
  seed("auto", []);
  useInboxStore.setState({ sessions: { [CONV]: sessionRow({ agent_status: "working" }) } } as any);
  const runtime = await mount(<ReadAloudRuntime />);
  await settle(100);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Let me check the next file.")] } } as any));
  await act(async () => useInboxStore.setState({ sessions: { [CONV]: sessionRow({ agent_status: "idle", agent_status_updated_at: Date.now() }) } } as any));
  // Past the settle time of the line itself, the status already says idle, and the final answer has not synced yet.
  await settle(2200);
  expect(spoken).toEqual([]);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Let me check the next file."), reply(6, "All done, the tests pass.")] } } as any));
  await until(() => spoken.length > 0, "the final answer is read", 15_000);
  expect(spoken).toEqual(["All done, the tests pass."]);
  await runtime.unmount();
}, 40_000);

test("a turn that waits on a permission reads nothing", async () => {
  seed("auto", []);
  useInboxStore.setState({ sessions: { [CONV]: sessionRow({ agent_status: "permission_blocked" }) } } as any);
  const runtime = await mount(<ReadAloudRuntime />);
  await settle(100);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "I need to run a command. May I?")] } } as any));
  await settle(2800);
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  await runtime.unmount();
}, 30_000);

test("a reply that arrived while the window was hidden is read when it is back", async () => {
  seed("auto", []);
  const runtime = await mount(<ReadAloudRuntime />);
  await settle(100);
  Object.defineProperty(w.document, "visibilityState", { value: "hidden", configurable: true });
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Done while you were away.")] } } as any));
  await settle(2600);
  expect(spoken).toEqual([]);
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
  await act(async () => void w.document.dispatchEvent(new w.Event("visibilitychange")));
  await until(() => spoken.length > 0, "the waiting reply is read");
  expect(spoken).toEqual(["Done while you were away."]);
  await runtime.unmount();
}, 30_000);

test("a client clock ahead of the agent's machine does not hide a new reply", async () => {
  seed("auto", []);
  const runtime = await mount(<ReadAloudRuntime />);
  await settle(100);
  await act(async () => useInboxStore.setState({ messages: { [CONV]: [reply(5, "Stamped a minute behind.", Date.now() - 60_000)] } } as any));
  await until(() => spoken.length > 0, "the reply is read", 12_000);
  expect(spoken).toEqual(["Stamped a minute behind."]);
  await runtime.unmount();
}, 30_000);
