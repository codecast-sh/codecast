import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

const toasts: string[] = [];
mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: (m: string) => toasts.push(m), info: (m: string) => toasts.push(m), success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { dictationHost } from "../../../lib/dictation/host";
import { _resetDictationForTests } from "@codecast/shared/contracts/dictation";
import { voiceWait } from "../../../lib/readAloud/host";
import { _resetReadAloudForTests, readAloudState, stopReadAloud, subscribeReadAloud } from "../../../lib/readAloud/player";
import { ReadAloudButton } from "../ReadAloudButton";
import { ReadAloudRuntime } from "../ReadAloudRuntime";

// Read new replies on the web: the real runtime, the real rule, the real
// player, over a fake browser voice and a fake server.
// Run: bun test components/readAloud/__tests__/readAloud.replies.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV = "jx7readaloud".padEnd(32, "0");
const OTHER = "jx7otherconv".padEnd(32, "0");
const mid = (n: number) => `kx7msg${String(n).padStart(3, "0")}`.padEnd(32, "0");

let spoken: string[];
let ended: Array<() => void>;
let vendorCalls: Array<{ message_id: string; chunk: number }>;
let clips: Array<{ ended: () => void; paused: boolean }>;
let refuseAutoplay: boolean;
/** Whether the player left idle at all: a read that is only loading has not spoken yet, and has still started. */
let everStarted: boolean;
/** Nothing was read, nothing was asked of the server, and no read even began. */
const silent = () => {
  expect(spoken).toEqual([]);
  expect(vendorCalls).toEqual([]);
  expect(everStarted).toBe(false);
};

function installVoice() {
  (w as any).SpeechSynthesisUtterance = class {
    voice: any = null;
    lang = "";
    onend: (() => void) | null = null;
    onerror: ((e: { error: string }) => void) | null = null;
    constructor(public text: string) {}
  };
  (globalThis as any).SpeechSynthesisUtterance = (w as any).SpeechSynthesisUtterance;
  let current: any = null;
  (w as any).speechSynthesis = {
    getVoices: () => [{ name: "Local", localService: true, lang: "en-US", default: true, voiceURI: "Local" }],
    addEventListener() {},
    removeEventListener() {},
    speak: (u: any) => {
      spoken.push(u.text);
      current = u;
      ended.push(() => u.onend?.());
    },
    cancel: () => current?.onerror?.({ error: "canceled" }),
  };
}
function installAudio() {
  (URL as any).revokeObjectURL = () => {};
  (globalThis as any).Audio = class {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public src: string) {
      clips.push({ paused: false, ended: () => this.onended?.() });
    }
    play() {
      if (refuseAutoplay) return Promise.reject(Object.assign(new Error("play() failed because the user didn't interact with the document first."), { name: "NotAllowedError" }));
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
const AUDIO = { ok: true, chunk: 0, chunks: 1, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([1]).buffer };
const LIMITED = { ok: false, reason: "limited", error: "Read aloud limit reached for today" };

type Msg = { _id: string; role: string; timestamp: number; content?: string; tool_calls?: unknown[] };
const reply = (n: number, content: string, timestamp = Date.now()): Msg => ({ _id: mid(n), role: "assistant", timestamp, content });
const HISTORY = reply(1, "An answer from before.", Date.now() - 60 * 60_000);

type Turn = { agent_status?: string; has_pending?: boolean; awaiting_input?: boolean };
/** A row whose agent has been quiet for an hour is settled (a reply is read after it holds still); one that is at work, or just was, is live. */
const rowAge = (turn: Turn) => (Object.values(turn).some(Boolean) ? { updated_at: Date.now(), last_heartbeat: Date.now() } : { updated_at: Date.now() - 3_600_000 });
function seed(user: object, messages: Msg[], turn: Turn = {}, extra: object = {}) {
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Tester", ...user },
    messages: { [CONV]: messages },
    sessions: { [CONV]: { _id: CONV, message_count: messages.length, ...rowAge(turn), ...turn } },
    tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${CONV}`, createdAt: 1 }],
    activeTabId: "t1",
    sidePanelSessionId: null,
    stageWide: null,
    call: { ...(useInboxStore.getState() as any).call, phase: "idle" },
    ...extra,
  } as any);
  useInboxStore.getState().setCurrentSession(CONV, "gesture");
}
const AUTO = { read_aloud: "on", read_aloud_replies: "on" };
const append = (...next: Msg[]) => act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [...(s.messages[CONV] ?? []), ...next] } })));
const setTurn = (turn: Turn) => act(async () => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], has_pending: false, awaiting_input: false, agent_status: undefined, ...turn } } })));

async function mount(ui: React.ReactElement, client = fakeConvex(NO_KEY)) {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<ConvexProvider client={client}>{ui}</ConvexProvider>));
  return {
    container,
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
/** Longer than the time a reply holds still before it is read. */
const WHILE = 2_600;

let visibility = "visible";
const setVisibility = (v: string) => {
  visibility = v;
  Object.defineProperty(w.document, "visibilityState", { value: v, configurable: true });
  w.document.dispatchEvent(new w.Event("visibilitychange"));
};

beforeEach(() => {
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
  visibility = "visible";
  spoken = [];
  ended = [];
  vendorCalls = [];
  clips = [];
  refuseAutoplay = false;
  everStarted = false;
  subscribeReadAloud(() => {
    if (readAloudState().phase !== "idle") everStarted = true;
  });
  voiceWait.ms = 20;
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
  delete (w.navigator as any).locks;
  Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true });
});

test("off by default: with Read aloud on and the new-replies switch off, a new reply is not read", async () => {
  seed({ read_aloud: "on" }, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("the new-replies switch alone, with Read aloud off, reads nothing", async () => {
  seed({ read_aloud_replies: "on" }, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("what the conversation held when it was opened is never read", async () => {
  seed(AUTO, [HISTORY, reply(5, "Written a moment ago, before it was opened.")]);
  const ui = await mount(<ReadAloudRuntime />);
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("a reply that finishes while it is open is read once, in its prose, and says nothing on failure", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass.\n```\nrm -rf build\n```"));
  await until(() => spoken.length > 0, "the device voice reads it");
  // No key: the vendor was asked first, then the device's voice read it.
  expect(vendorCalls).toEqual([{ message_id: mid(2), chunk: 0 }]);
  expect(spoken.join(" ")).toBe("Done, the tests pass.");
  expect(w.document.querySelector("[role=status] button[aria-label='Stop reading']")).not.toBeNull();
  await act(async () => ended[0]!());
  await until(() => readAloudState().phase === "idle", "it ends");
  await settle(WHILE);
  expect(spoken.length).toBe(1);
  expect(vendorCalls.length).toBe(1);
  expect(toasts).toEqual([]);
  await ui.unmount();
}, 30_000);

test("what a turn says between its tool calls is not read: only its last reply, once the turn is over", async () => {
  seed(AUTO, [HISTORY], { agent_status: "working" });
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Let me look at the tests first."));
  await append(reply(3, "Now the second file."));
  await settle(WHILE);
  silent();
  await append(reply(4, "All done, everything passes."));
  await settle(WHILE);
  silent();
  await setTurn({ agent_status: "idle" });
  await until(() => spoken.length > 0, "the answer is read");
  expect(spoken.join(" ")).toBe("All done, everything passes.");
  await settle(WHILE);
  expect(spoken.length).toBe(1);
  await ui.unmount();
}, 30_000);

test("an interrupted turn that ended on a line with a tool call reads nothing, and the next answer is read", async () => {
  seed(AUTO, [HISTORY], { agent_status: "working" });
  const ui = await mount(<ReadAloudRuntime />);
  await append({ ...reply(2, "Let me look at the config first."), tool_calls: [{ id: "t1", name: "Read", input: "{}" }] });
  await setTurn({ agent_status: "idle" });
  await settle(5_500);
  silent();
  await append(reply(3, "It was the port."));
  await until(() => spoken.length > 0, "the answer is read");
  expect(spoken.join(" ")).not.toContain("Let me look");
  await ui.unmount();
}, 30_000);

test("a tool call that joins a line already here keeps it from being read", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  const line = reply(2, "Let me look at the config first.");
  await append(line);
  await settle(300);
  await act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [HISTORY, { ...line, tool_calls: [{ id: "t1", name: "Read", input: "{}" }] }] } })));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("a teammate's session is not read by itself, whatever its row says, and one's own is", async () => {
  seed(AUTO, [HISTORY]);
  const owner = (user_id: string) => act(async () => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], user_id } } })));
  await owner("u2");
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Let me look at the config first."));
  await settle(WHILE);
  await append(reply(3, "Now the second file."));
  await settle(WHILE);
  silent();
  await owner("u1");
  await append(reply(4, "All done."));
  await until(() => spoken.length > 0, "one's own is read");
  expect(spoken.join(" ")).toBe("All done.");
  await ui.unmount();
}, 30_000);

test("a session with no row here is judged by its conversation, and read by nobody without one", async () => {
  for (const [user_id, reads] of [["u2", false], [undefined, false], ["u1", true]] as const) {
    seed(AUTO, [HISTORY], {}, { sessions: {}, conversations: user_id ? { [CONV]: { _id: CONV, user_id } } : {} });
    await act(async () => useInboxStore.setState({ sessions: {} } as any));
    const ui = await mount(<ReadAloudRuntime />);
    await append(reply(2, "Done, the tests pass."));
    if (reads) await until(() => spoken.length > 0, "one's own is read");
    else {
      await settle(WHILE);
      silent();
    }
    await ui.unmount();
  }
}, 30_000);

test("a page nobody has clicked yet asks the voice service for nothing, and does once it was", async () => {
  const activation = { hasBeenActive: false };
  Object.defineProperty(w.navigator, "userActivation", { value: activation, configurable: true });
  Object.defineProperty(globalThis.navigator, "userActivation", { value: activation, configurable: true });
  try {
    seed(AUTO, [HISTORY]);
    const ui = await mount(<ReadAloudRuntime />, fakeConvex(AUDIO));
    await append(reply(2, "Done, the tests pass."));
    await settle(WHILE);
    silent();
    activation.hasBeenActive = true;
    await append(reply(3, "And the build is green."));
    await until(() => clips.length > 0, "the next reply is read");
    expect(vendorCalls.map((c) => c.message_id)).toEqual([mid(3)]);
    await ui.unmount();
  } finally {
    delete (w.navigator as any).userActivation;
    delete (globalThis.navigator as any).userActivation;
  }
}, 30_000);

test("nothing is read while the agent waits on the person", async () => {
  seed(AUTO, [HISTORY], { awaiting_input: true });
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Which of the two do you want?"));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("a read in progress is never cut: the newest reply waits for it, and the ones before it are dropped", async () => {
  const pressed = reply(9, "A reply someone pressed Read aloud on.", Date.now() - 60 * 60_000);
  seed(AUTO, [pressed]);
  const ui = await mount(
    <>
      <ReadAloudButton conversationId={CONV} messageId={pressed._id} content={pressed.content} />
      <ReadAloudRuntime />
    </>,
  );
  await act(async () => (ui.container.querySelector("button[aria-label='Read aloud']") as HTMLButtonElement).click());
  await until(() => spoken.length === 1, "the pressed read plays");
  await append(reply(2, "First new reply."));
  await settle(300);
  await append(reply(3, "Second new reply."));
  await settle(WHILE);
  expect(spoken).toEqual(["A reply someone pressed Read aloud on."]);
  expect(readAloudState().messageId).toBe(pressed._id);
  await act(async () => ended[0]!());
  await until(() => spoken.length === 2, "the newest waits its turn");
  expect(spoken[1]).toBe("Second new reply.");
  await act(async () => ended[1]!());
  await settle(WHILE);
  expect(spoken.length).toBe(2);
  await ui.unmount();
}, 30_000);

test("a hidden window reads nothing, and coming back to it starts nothing: only what finishes after that is read", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  setVisibility("hidden");
  await append(reply(2, "Done while you were away."));
  await settle(WHILE);
  silent();
  setVisibility("visible");
  expect(visibility).toBe("visible");
  await settle(WHILE);
  silent();
  await append(reply(3, "Done while you watch."));
  await until(() => spoken.length > 0, "the next reply is read");
  expect(spoken.join(" ")).toContain("Done while you watch.");
  await ui.unmount();
}, 30_000);

test("a conversation that is not the open one is not read", async () => {
  seed(AUTO, [HISTORY]);
  useInboxStore.setState({ messages: { [CONV]: [HISTORY], [OTHER]: [] }, sessions: { [OTHER]: { _id: OTHER, message_count: 0 } } } as any);
  const ui = await mount(<ReadAloudRuntime />);
  await act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [OTHER]: [{ ...reply(7, "A background session finished."), _id: mid(7) }] } })));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("a split view reads the focused pane's conversation only, and nothing the stage folds away", async () => {
  const { leavesOf } = await import("../../../store/stageSplit");
  seed(AUTO, [HISTORY], {}, { stageWide: null });
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [OTHER]: [] }, sessions: { ...s.sessions, [OTHER]: { _id: OTHER, message_count: 0, updated_at: Date.now() - 3_600_000 } } }));
  const ui = await mount(<ReadAloudRuntime />);
  await act(async () => void useInboxStore.getState().stageInsertLeaf("root" as any, "right" as any, `/conversation/${OTHER}`, { focus: false }));
  const leaves = leavesOf(useInboxStore.getState().tabs[0]!.layout);
  const second = leaves.find((l) => l.path === `/conversation/${OTHER}`)!;
  // The pane without the focus is on screen, but it is not the conversation the person is in.
  await act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [OTHER]: [reply(6, "The unfocused pane finished.")] } })));
  await settle(WHILE);
  silent();
  // The stage gives the second pane the whole width: the focused one is folded away and nothing it says is read.
  await act(async () => useInboxStore.getState().setStageWide({ tabId: "t1", leafId: second.id }));
  await append(reply(2, "Said behind the wide pane."));
  await settle(WHILE);
  silent();
  // Back to the split: what finishes in the focused pane now is read.
  await act(async () => useInboxStore.getState().setStageWide(null));
  await append(reply(3, "Said in the focused pane."));
  await until(() => spoken.length > 0, "the focused pane is read");
  expect(spoken.join(" ")).toBe("Said in the focused pane.");
  await ui.unmount();
}, 30_000);

test("older rows that a history page or a reconnect brings in are not read", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  const older = reply(3, "A much older reply from a page of history.", Date.now() - 3 * 3_600_000);
  await act(async () => useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [CONV]: [older, ...s.messages[CONV]] } })));
  await append(reply(4, "Another one that is hours old.", Date.now() - 2 * 3_600_000));
  await settle(WHILE);
  silent();
  await ui.unmount();
}, 30_000);

test("leaving the conversation stops it, and switching the setting off stops it", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await until(() => spoken.length > 0, "speaking");
  await act(async () => useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${OTHER}`, createdAt: 1 }] } as any));
  await until(() => readAloudState().phase === "idle", "the voice goes with the conversation");
  await act(async () => useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${CONV}`, createdAt: 1 }] } as any));
  await append(reply(3, "A second answer."));
  await until(() => spoken.length === 2, "speaking again");
  await act(async () => useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on" } } as any));
  await until(() => readAloudState().phase === "idle", "the switch ends the read");
  await ui.unmount();
}, 30_000);

test("starting dictation stops it, and nothing is read while it runs", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await until(() => spoken.length > 0, "speaking");
  (w as any).__dictationTestHost = { open: async () => ({ finish: async () => {}, close: () => {} }) };
  await act(async () => {
    await dictationHost(() => null).open({ onPartial() {}, onUtterance() {}, onFailed() {}, onDropped() {} }, { aborted: false });
  });
  expect(readAloudState().phase).toBe("idle");
  await append(reply(3, "Said while you dictate."));
  await settle(WHILE);
  expect(spoken.length).toBe(1);
  await ui.unmount();
}, 30_000);

test("a huddle holds a new reply back", async () => {
  seed(AUTO, [HISTORY], {}, { call: { ...(useInboxStore.getState() as any).call, phase: "connected", muted: true } });
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await settle(WHILE);
  silent();
  // The huddle ends: the reply that waited is read now.
  await act(async () => useInboxStore.setState((s: any) => ({ call: { ...s.call, phase: "idle" } })));
  await until(() => spoken.length > 0, "read once the huddle is over");
  await ui.unmount();
}, 30_000);

test("a browser that refuses sound before a gesture: no toast, no error line, and no second try", async () => {
  refuseAutoplay = true;
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />, fakeConvex(AUDIO));
  await append(reply(2, "Done, the tests pass."));
  await until(() => clips.length > 0, "the clip was tried");
  await settle(WHILE);
  expect(toasts).toEqual([]);
  expect(clips.length).toBe(1);
  expect(vendorCalls.length).toBe(1);
  expect(readAloudState()).toMatchObject({ phase: "idle", error: null });
  await ui.unmount();
}, 30_000);

test("the day's allowance spent: quiet, no device voice, and the next reply asks nothing", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />, fakeConvex(LIMITED));
  await append(reply(2, "Done, the tests pass."));
  await until(() => vendorCalls.length === 1, "the first is asked");
  await settle(WHILE);
  expect(spoken).toEqual([]);
  expect(toasts).toEqual([]);
  await append(reply(3, "Another answer."));
  await settle(WHILE);
  expect(vendorCalls.length).toBe(1);
  expect(toasts).toEqual([]);
  await ui.unmount();
}, 30_000);

// ── Two windows ──────────────────────────────────────────────────────────
/** A navigator.locks with a lock table shared by "both windows". */
function installLocks() {
  const held = new Set<string>();
  (w.navigator as any).locks = {
    request: async (name: string, _o: unknown, cb: (l: unknown) => unknown) => {
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  return held;
}

test("two windows on the same conversation read a reply once: the one that does not hold its right says nothing", async () => {
  const { claimReply } = await import("../../../lib/readAloud/crossWindow");
  installLocks();
  seed(AUTO, [HISTORY]);
  // The other window got there first.
  const theirs = await claimReply(mid(2));
  expect(theirs).not.toBeNull();
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await settle(WHILE);
  silent();
  theirs!();
  await ui.unmount();
}, 30_000);

test("the right to a reply goes back when this window did not read it, so the other may", async () => {
  const { claimReply } = await import("../../../lib/readAloud/crossWindow");
  installLocks();
  seed(AUTO, [HISTORY], {}, { call: { ...(useInboxStore.getState() as any).call, phase: "idle" } });
  const ui = await mount(<ReadAloudRuntime />);
  // A microphone opens between the rule's look and the start: the start is refused and the reply's lock is given back.
  const { startAutoReadAloud } = await import("../../../lib/readAloud/player");
  useInboxStore.setState({ call: { ...(useInboxStore.getState() as any).call, phase: "connected" } } as any);
  expect(startAutoReadAloud({ conversationId: CONV, messageId: mid(2), text: "x" })).toBe(false);
  const other = await claimReply(mid(2));
  expect(other).not.toBeNull();
  other!();
  await ui.unmount();
}, 30_000);

test("a tab from before new replies were read, which never says its read ended, holds them back for a minute only", async () => {
  const { listenForClaims, voiceHeldElsewhere } = await import("../../../lib/readAloud/crossWindow");
  listenForClaims(() => {});
  const other = new BroadcastChannel("codecast.readAloud");
  const real = Date.now;
  try {
    other.postMessage({ claim: "an-older-tab" });
    await settle(100);
    expect(voiceHeldElsewhere()).toBe(true);
    Date.now = () => real() + 61_000;
    expect(voiceHeldElsewhere()).toBe(false);
    // A window that says when it is over is waited for longer.
    Date.now = real;
    other.postMessage({ hold: "another-window" });
    await settle(100);
    Date.now = () => real() + 61_000;
    expect(voiceHeldElsewhere()).toBe(true);
  } finally {
    Date.now = real;
    other.postMessage({ release: "another-window" });
    await settle(100);
    other.close();
  }
});

test("a line above a tool call that has not come back is not read, on a row whose status nobody reports", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  const row = (o: object) => act(async () => useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [CONV]: { ...s.sessions[CONV], ...o } } })));
  const at = Date.now() - 3_600_000;
  await row({ updated_at: at, last_role_is_user: false, activity: { at: Date.now(), tool: "Bash" } });
  await append(reply(2, "Let me run the tests."));
  await settle(5_000);
  silent();
  await row({ activity: null });
  await append(reply(3, "All of them pass."));
  await until(() => spoken.length > 0, "the answer is read");
  expect(spoken.join(" ")).not.toContain("Let me run");
  await ui.unmount();
}, 30_000);

test("a reply's right is kept for as long as another window could still take the reply for new", async () => {
  const { REPLY_LOCK_MS } = await import("../../../lib/readAloud/crossWindow");
  const { CLOCK_SKEW_MS, REPLY_FRESH_MS } = await import("@codecast/shared/contracts/readAloudReply");
  expect(REPLY_LOCK_MS).toBeGreaterThanOrEqual(REPLY_FRESH_MS + CLOCK_SKEW_MS);
});

test("a read pressed while a new reply asks for its right keeps its place", async () => {
  const { readAloudPlace, startAutoReadAloud, startReadAloud } = await import("../../../lib/readAloud/player");
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await act(async () => void startReadAloud({ conversationId: CONV, messageId: mid(1), text: "An answer from before." }));
  expect(startAutoReadAloud({ conversationId: CONV, messageId: mid(2), text: "x" })).toBe(false);
  expect(readAloudPlace()).toEqual({ conversationId: CONV, owner: null });
  await ui.unmount();
}, 30_000);

test("another window's read that is playing holds a new reply back until it is over", async () => {
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await settle(50);
  const other = new BroadcastChannel("codecast.readAloud");
  other.postMessage({ hold: "another-window" });
  await settle(100);
  await append(reply(2, "Done, the tests pass."));
  await settle(WHILE);
  silent();
  other.postMessage({ release: "another-window" });
  await until(() => spoken.length > 0, "read once the other window is done");
  other.close();
  await ui.unmount();
}, 30_000);

// ── A read that has not been heard yet ───────────────────────────────────
/** A navigator.locks that grants a right only when told to. */
function installSlowLocks() {
  const grants: Array<() => void> = [];
  const held = new Set<string>();
  (w.navigator as any).locks = {
    request: async (name: string, _o: unknown, cb: (l: unknown) => unknown) => {
      await new Promise<void>((r) => grants.push(r));
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  return { grants, held };
}

test("a right granted after the switch went off, or after the window was hidden and shown again, is given back unread", async () => {
  const ways: Array<[string, () => Promise<void>]> = [
    ["the switch goes off", () => act(async () => useInboxStore.setState({ currentUser: { _id: "u1", read_aloud: "on" } } as any))],
    ["hidden and shown again", async () => {
      await act(async () => setVisibility("hidden"));
      await act(async () => setVisibility("visible"));
    }],
  ];
  for (const [way, leave] of ways) {
    const { grants, held } = installSlowLocks();
    seed(AUTO, [HISTORY]);
    const ui = await mount(<ReadAloudRuntime />, fakeConvex(AUDIO));
    await append(reply(2, "Done, the tests pass."));
    await until(() => grants.length === 1, `the right is asked for: ${way}`);
    await leave();
    await act(async () => grants[0]!());
    await settle(200);
    silent();
    expect({ way, held: held.size }).toEqual({ way, held: 0 });
    await ui.unmount();
  }
}, 30_000);

/** A server whose answer comes when told to. */
function slowConvex(answer: unknown) {
  const client = fakeConvex(answer);
  const answers: Array<() => void> = [];
  (client as any).action = async (_fn: unknown, args: { message_id: string; chunk: number }) => {
    vendorCalls.push(args);
    await new Promise<void>((r) => answers.push(r));
    return answer;
  };
  return { client, answers };
}

test("a window hidden while a new reply still loads never begins to speak it, by a clip or by the device's voice", async () => {
  for (const answer of [AUDIO, NO_KEY]) {
    vendorCalls = [];
    const { client, answers } = slowConvex(answer);
    seed(AUTO, [HISTORY]);
    const ui = await mount(<ReadAloudRuntime />, client);
    await append(reply(2, "Done, the tests pass."));
    await until(() => answers.length === 1, "its audio is asked for");
    await act(async () => setVisibility("hidden"));
    expect(readAloudState().phase).toBe("idle");
    await act(async () => answers[0]!());
    await settle(200);
    expect(clips).toEqual([]);
    expect(spoken).toEqual([]);
    await act(async () => setVisibility("visible"));
    await ui.unmount();
  }
}, 30_000);

test("a window hidden while the device's voice is still being looked for never begins to speak", async () => {
  voiceWait.ms = 1_500;
  (w as any).speechSynthesis.getVoices = () => [];
  seed(AUTO, [HISTORY]);
  const ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await until(() => readAloudState().phase === "playing", "the device's voice is looked for");
  await act(async () => setVisibility("hidden"));
  expect(readAloudState().phase).toBe("idle");
  (w as any).speechSynthesis.getVoices = () => [{ name: "Local", localService: true, lang: "en-US", default: true, voiceURI: "Local" }];
  await settle(1_800);
  expect(spoken).toEqual([]);
  await ui.unmount();
}, 30_000);

test("hiding the window leaves alone a new reply that is being heard, and a read someone pressed that still loads", async () => {
  seed(AUTO, [HISTORY]);
  let ui = await mount(<ReadAloudRuntime />);
  await append(reply(2, "Done, the tests pass."));
  await until(() => spoken.length === 1, "it is heard");
  await act(async () => setVisibility("hidden"));
  expect(readAloudState()).toMatchObject({ phase: "playing", messageId: mid(2) });
  await act(async () => setVisibility("visible"));
  await ui.unmount();
  // The player remembers for a while that the server has no voice: the next read starts afresh.
  _resetReadAloudForTests();

  const pressed = reply(9, "A reply someone pressed Read aloud on.", Date.now() - 60 * 60_000);
  const { client, answers } = slowConvex(AUDIO);
  seed(AUTO, [pressed]);
  ui = await mount(
    <>
      <ReadAloudButton conversationId={CONV} messageId={pressed._id} content={pressed.content} />
      <ReadAloudRuntime />
    </>,
    client,
  );
  await act(async () => (ui.container.querySelector("button[aria-label='Read aloud']") as HTMLButtonElement).click());
  await until(() => answers.length === 1, "its audio is asked for");
  await act(async () => setVisibility("hidden"));
  await act(async () => answers[0]!());
  await until(() => clips.length === 1, "it is read");
  await act(async () => setVisibility("visible"));
  await ui.unmount();
}, 30_000);
