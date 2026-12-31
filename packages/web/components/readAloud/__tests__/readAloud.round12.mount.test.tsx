import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const toasts: string[] = [];
mock.module("sonner", () => {
  const noop = () => 1;
  return { toast: Object.assign(noop, { error: (m: string) => toasts.push(m), info: noop, success: noop, warning: noop, dismiss: () => {}, loading: noop, custom: noop, promise: (p: any) => p }), Toaster: () => null };
});
import { act, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { _resetDictationForTests } from "@codecast/shared/contracts/dictation";
import { _resetReadAloudForTests, readAloudState, stopReadAloud } from "../../../lib/readAloud/player";
import { leavesOf } from "../../../store/stageSplit";
import { READ_ALOUD_CUT_NOTE } from "@codecast/shared/contracts/readAloud";
import { useTranscriptShows } from "../../../lib/readAloud/useTranscriptShows";
import { subscribeTranscripts, transcriptShows } from "../../../lib/readAloud/transcripts";
import { placeShowsConversation } from "../../../lib/readAloud/place";
import { ReadAloudButton } from "../ReadAloudButton";
import { ReadAloudComposerSlot } from "../ReadAloudPill";
import { ReadAloudRuntime } from "../ReadAloudRuntime";

// Read aloud on the web, a transcript that draws another session in the same element, a reply still
// being written, the pill's place and its loading state.
// Run: bun test --isolate components/readAloud/__tests__/readAloud.round12.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONV = "jx7readaloud".padEnd(32, "0"); // 32 chars of [a-z0-9] => isConvexId
const mid = (n: number) => `kx7msg${String(n).padStart(3, "0")}`.padEnd(32, "0");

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
    getVoices: () => [{ name: "Local", localService: true, lang: "en-US", default: true, voiceURI: "Local" }],
    addEventListener: () => {},
    removeEventListener: () => {},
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

function seed(mode: "on" | null, messages: Msg[], extra: object = {}) {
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
const THIRD = "jx7third".padEnd(32, "0");

/** A transcript as the conversation screen draws it: one element that carries the conversation it draws now. */
function Main({ shows, children }: { shows: string; children?: React.ReactNode }) {
  const ref = useTranscriptShows(shows);
  return <main ref={ref} data-cc-conversation>{children}</main>;
}
function Transcript({ shows, message, forId }: { shows: string; message: Msg | null; forId?: string }) {
  return <Main shows={shows}>{message ? <Block conversationId={forId ?? shows} message={message} /> : null}</Main>;
}

/** A service whose parts answer when the test says so. */
function slowConvex(chunks: number, hold: number[]) {
  const client = fakeConvex(NO_KEY);
  const release = new Map<number, () => void>();
  (client as any).action = (_fn: unknown, args: { message_id: string; chunk: number }) => {
    vendorCalls.push(args);
    const part = { ok: true, chunk: args.chunk, chunks, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([args.chunk]).buffer };
    if (!hold.includes(args.chunk)) return Promise.resolve(part);
    return new Promise((res) => release.set(args.chunk, () => res(part)));
  };
  return { client, release };
}

// 1. The voice follows the conversation a transcript draws now, not the element.

test("the inbox draws the next session in the same element: the voice stops, and nothing it asked for plays", async () => {
  const a = reply(1, LONG);
  const b = reply(2, LONG);
  seed("on", [a]);
  const { client, release } = slowConvex(2, [1]);
  const runtime = await mount(<ReadAloudRuntime />, client);
  const view = await mount(<Transcript shows={CONV} message={a} />, client);
  const element = view.container.querySelector("main");
  await pressed(view);
  await until(() => clips.length === 1, "the first part plays");
  expect(vendorCalls.map((c) => c.chunk)).toEqual([0, 1]);
  // The person opens another session: the same element draws it. The store and the element change in one step.
  await act(async () => {
    useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${OTHER}`, createdAt: 1 }] } as any);
    useInboxStore.getState().setCurrentSession(OTHER, "gesture");
  });
  await view.rerender(<Transcript shows={OTHER} message={b} />);
  expect(view.container.querySelector("main")).toBe(element);
  await until(() => readAloudState().phase === "idle", "the voice stops");
  expect(clips[0]!.paused).toBe(true);
  // The part that was on its way arrives late: it is dropped, and nothing more is asked for.
  release.get(1)?.();
  await settle(100);
  expect(clips).toHaveLength(1);
  expect(vendorCalls.map((c) => c.chunk)).toEqual([0, 1]);
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("the element alone changes what it draws, with the store untouched: the voice stops at once", async () => {
  const a = reply(1, LONG);
  seed("on", [a], { tabs: [{ id: "t1", title: "Project", path: "/projects/pr-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  const view = await mount(<Transcript shows={CONV} message={a} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  await settle(1200);
  expect(readAloudState().phase).toBe("playing");
  // The message's own block stays mounted (nothing unmounts to prompt a look): only what the element draws changes.
  await view.rerender(<Transcript shows={OTHER} message={a} forId={CONV} />);
  // Not the one-second look: the change itself is seen.
  await settle(150);
  expect(readAloudState().phase).toBe("idle");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("the message leaving the page while its conversation is still drawn does not stop the read", async () => {
  const a = reply(1, LONG);
  seed("on", [a], { tabs: [{ id: "t1", title: "Project", path: "/projects/pr-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  const view = await mount(<Transcript shows={CONV} message={a} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  // The list's windowing takes the row away: the transcript is still open on the same conversation.
  await view.rerender(<Transcript shows={CONV} message={null} />);
  await settle(1500);
  expect(view.container.querySelector("[data-cc-message]")).toBeNull();
  expect(readAloudState().phase).toBe("playing");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a split pane that still shows the conversation keeps the read when another element draws something else", async () => {
  const a = reply(1, LONG);
  seed("on", [a], { messages: { [CONV]: [a], [OTHER]: [] } });
  const runtime = await mount(<ReadAloudRuntime />);
  await act(async () => void st().stageInsertLeaf("root" as any, "right" as any, `/conversation/${OTHER}`, { focus: false }));
  expect(leavesOf(st().tabs[0]!.layout).length).toBe(2);
  const view = await mount(<Transcript shows={CONV} message={a} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  // This element now draws a third conversation, but the other pane of the tab still shows the one being read.
  await view.rerender(<Transcript shows={THIRD} message={null} />);
  await settle(1500);
  expect(readAloudState().phase).toBe("playing");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a sub session's panel inside another transcript: the outer one changing keeps the read, the panel changing stops it", async () => {
  const a = reply(1, LONG);
  seed("on", [a], { tabs: [{ id: "t1", title: "Project", path: "/projects/pr-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  const nested = (outer: string, inner: string) => (
    <Main shows={outer}>
      <Transcript shows={inner} message={a} />
    </Main>
  );
  const view = await mount(nested(THIRD, CONV));
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  await view.rerender(nested(OTHER, CONV));
  await settle(1500);
  expect(readAloudState().phase).toBe("playing");
  await view.rerender(nested(OTHER, THIRD));
  await settle(150);
  expect(readAloudState().phase).toBe("idle");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a transcript's registration follows its id in the same commit, tells the runtime once per change, and goes with the element", async () => {
  const seen: string[] = [];
  const off = subscribeTranscripts(() => void seen.push("changed"));
  const view = await mount(<Main shows={CONV} />);
  const main = view.container.querySelector("main")!;
  expect(transcriptShows(main)).toBe(CONV);
  expect(placeShowsConversation(main, CONV)).toBe(true);
  expect(placeShowsConversation(main, OTHER)).toBe(false);
  const before = seen.length;
  await view.rerender(<Main shows={CONV} />);
  expect(seen).toHaveLength(before);
  await view.rerender(<Main shows={OTHER} />);
  expect(view.container.querySelector("main")).toBe(main);
  expect([transcriptShows(main), seen.length]).toEqual([OTHER, before + 1]);
  expect(main.hasAttribute("data-cc-conversation-id")).toBe(false);
  await view.unmount();
  expect(transcriptShows(main)).toBeUndefined();
  expect(seen.length).toBe(before + 2);
  off();
});

test("a transcript that never said what it draws shows nothing: the voice pressed in it stops", async () => {
  const a = reply(1, LONG);
  seed("on", [a], { tabs: [{ id: "t1", title: "Project", path: "/projects/pr-1", createdAt: 1 }] });
  const runtime = await mount(<ReadAloudRuntime />);
  // No registration: a bare element that only carries the marker.
  const view = await mount(<main data-cc-conversation><Block conversationId={CONV} message={a} /></main>);
  expect(placeShowsConversation(view.container.querySelector("main")!, CONV)).toBe(false);
  await pressed(view);
  await settle(300);
  expect(readAloudState().phase).toBe("idle");
  // What is no transcript at all is judged by being on screen alone.
  expect(placeShowsConversation(view.container, CONV)).toBe(true);
  await view.unmount();
  await runtime.unmount();
}, 30_000);

// 2. A reply that is still being written.

const setContent = (id: string, content: string) =>
  act(async () => void useInboxStore.setState({ messages: { [CONV]: [{ _id: id, role: "assistant", timestamp: 1, content }] } } as any));

test("a reply that grows while it is read: what was said stays, and at the end the rest is said not to be read", async () => {
  const m = reply(1, "The first sentence.");
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  expect(spoken).toEqual(["The first sentence."]);
  await setContent(m._id, "The first sentence. The second one arrived later.");
  await act(async () => ended.shift()!());
  await until(() => spoken.length === 2, "the note");
  expect(spoken).toEqual(["The first sentence.", READ_ALOUD_CUT_NOTE]);
  await act(async () => ended.shift()!());
  await until(() => readAloudState().phase === "idle", "done");
  expect(spoken).toHaveLength(2);
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a reply that grows into an open tag: nothing past it is spoken, and the rest is said not to be read", async () => {
  const m = reply(1, "The first sentence.");
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  await setContent(m._id, "The first sentence.\n<thinking>SECRET plan that is still being written");
  await act(async () => ended.shift()!());
  await until(() => spoken.length === 2, "the note");
  expect(spoken).toEqual(["The first sentence.", READ_ALOUD_CUT_NOTE]);
  expect(spoken.join(" ")).not.toContain("SECRET");
  await act(async () => ended.shift()!());
  await until(() => readAloudState().phase === "idle", "done");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a reply that did not change says nothing extra", async () => {
  const m = reply(1, "The first sentence.");
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  await act(async () => ended.shift()!());
  await until(() => readAloudState().phase === "idle", "done");
  expect(spoken).toEqual(["The first sentence."]);
  await view.unmount();
  await runtime.unmount();
}, 30_000);

test("a reply replaced between two parts is not read on", async () => {
  const m = reply(1, "First part. Second part.");
  seed("on", [m]);
  const { client } = slowConvex(2, []);
  const runtime = await mount(<ReadAloudRuntime />, client);
  const view = await mount(<Block conversationId={CONV} message={m} />, client);
  await pressed(view);
  await until(() => clips.length === 1, "the first part plays");
  await setContent(m._id, "Other words entirely.");
  await act(async () => clips[0]!.ended());
  await until(() => spoken.includes(READ_ALOUD_CUT_NOTE), "the note");
  expect(clips).toHaveLength(1);
  await act(async () => ended.shift()!());
  await until(() => readAloudState().phase === "idle", "done");
  await view.unmount();
  await runtime.unmount();
}, 30_000);

// 3. The pill is in the flow of the message box, so it cannot cover Send.

test("the pill is drawn above the message box of the conversation being read, and nowhere fixed", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const composer = await mount(
    <form data-composer>
      <ReadAloudComposerSlot conversationId={CONV} />
      <textarea />
      <button type="submit">Send</button>
    </form>,
  );
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  const pills = [...w.document.querySelectorAll("[data-cc-read-aloud]")];
  expect(pills).toHaveLength(1);
  const pill = pills[0] as HTMLElement;
  expect(pill.closest("[data-composer]")).not.toBeNull();
  // Before the textarea and Send in the document, in the flow: no fixed or absolute placement anywhere on it.
  expect(pill.compareDocumentPosition(composer.container.querySelector("textarea")!) & 4).toBeTruthy();
  for (let n: Element | null = pill; n; n = n.parentElement) expect(n.className).not.toMatch(/\b(fixed|absolute|sticky)\b/);
  await view.unmount();
  await composer.unmount();
  await runtime.unmount();
}, 30_000);

test("a conversation with no message box (a shared page, a peek) gets the window's pill, fixed and outside any box", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const composer = await mount(
    <form data-composer>
      <ReadAloudComposerSlot conversationId={OTHER} />
      <textarea />
    </form>,
  );
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  const pills = [...w.document.querySelectorAll("[data-cc-read-aloud]")];
  expect(pills).toHaveLength(1);
  expect((pills[0] as HTMLElement).closest("[data-composer]")).toBeNull();
  expect((pills[0] as HTMLElement).className).toContain("fixed");
  await view.unmount();
  await composer.unmount();
  await runtime.unmount();
}, 30_000);

test("a message box that stays mounted while its session gets its real id draws the only pill", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const box = w.document.createElement("div");
  w.document.body.appendChild(box);
  const root = createRoot(box as unknown as HTMLElement);
  await act(async () => root.render(<ReadAloudComposerSlot conversationId="stub-1" />));
  await act(async () => root.render(<ReadAloudComposerSlot conversationId={CONV} />));
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  const pills = [...w.document.querySelectorAll("[data-cc-read-aloud]")];
  expect(pills).toHaveLength(1);
  expect(box.contains(pills[0] as never)).toBe(true);
  await view.unmount();
  await act(async () => root.unmount());
  box.remove();
  await runtime.unmount();
}, 30_000);

for (const remounts of [false, true]) {
  test(`a fork read before the server answers is read on under its real id (its transcript ${remounts ? "is drawn anew" : "stays"}), and still stops when it is left`, async () => {
    const STUB = "6f1c2d3e-0000-4000-8000-000000000001";
    const m = reply(1, "One sentence here. ".repeat(90));
    seed("on", [], {
      sessions: { [STUB]: { _id: STUB, session_id: STUB, updated_at: 1 } },
      messages: { [STUB]: [m] },
      tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${STUB}`, createdAt: 1 }],
    });
    st().setCurrentSession(STUB, "gesture");
    const { client } = slowConvex(3, []);
    // One tree, as in the app: the transcript changes in the commit that brings the new id, before the runtime's own effect.
    const Page = () => {
      const id = useInboxStore((s) => s.currentSessionId)!;
      const message = useInboxStore((s) => s.messages[id]?.[0]) as Msg | undefined;
      return (
        <>
          <ReadAloudRuntime />
          <Fragment key={remounts ? id : "same"}>
            <Transcript shows={id} message={message ?? null} />
            <ReadAloudComposerSlot conversationId={id} />
          </Fragment>
        </>
      );
    };
    const view = await mount(<Page />, client);
    await pressed(view);
    await until(() => clips.length === 1, "the first part plays");
    await act(async () => st().resolveForkSessionId(STUB, CONV));
    expect(st().sessions[CONV]?.session_id).toBe(STUB);
    expect(st().tabs[0]!.path).toContain(CONV);
    await settle(1200);
    expect(readAloudState().phase).toBe("playing");
    expect(clips[0]!.paused).toBe(false);
    // One pill, in the box of the conversation under the id it has now.
    const pills = [...w.document.querySelectorAll("[data-cc-read-aloud]")];
    expect(pills).toHaveLength(1);
    expect(view.container.contains(pills[0] as never)).toBe(true);
    // The next part plays, and a reply replaced after that is noticed under the real id.
    await act(async () => clips[0]!.ended());
    await until(() => clips.length === 2, "the second part plays");
    await act(async () => useInboxStore.setState({ messages: { [CONV]: [{ ...m, content: "Other words." }] } } as any));
    await act(async () => clips[1]!.ended());
    await until(() => readAloudState().phase !== "playing" || spoken.length > 0, "the read ends");
    expect(clips).toHaveLength(2);
    await act(async () => stopReadAloud());
    // And a read still ends when the person goes to another session.
    await act(async () => useInboxStore.setState({ messages: { [CONV]: [m] } } as any));
    await pressed(view);
    await until(() => clips.length === 3, "read again");
    await act(async () => {
      useInboxStore.setState({ tabs: [{ id: "t1", title: "Chat", path: `/inbox?s=${OTHER}`, createdAt: 1 }] } as any);
      st().setCurrentSession(OTHER, "gesture");
    });
    await until(() => readAloudState().phase === "idle", "the voice stops with the session");
    await view.unmount();
  }, 30_000);
}

test("Stop is a filled square in the toolbar", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const view = await mount(<Block conversationId={CONV} message={m} />);
  await pressed(view);
  await until(() => btn(view.container)?.getAttribute("aria-label") === "Stop reading", "the button is Stop");
  expect(btn(view.container)!.querySelector("svg")!.getAttribute("fill")).toBe("currentColor");
  await view.unmount();
}, 30_000);

test("two message boxes for one conversation draw one pill, in the pane the read was pressed in", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const other = await mount(<Main shows={CONV}><ReadAloudComposerSlot conversationId={CONV} /></Main>);
  const pane = await mount(
    <Main shows={CONV}>
      <Block conversationId={CONV} message={m} />
      <ReadAloudComposerSlot conversationId={CONV} />
    </Main>,
  );
  await pressed(pane);
  await until(() => spoken.length > 0, "speaking");
  const pills = [...w.document.querySelectorAll("[data-cc-read-aloud]")];
  expect(pills).toHaveLength(1);
  expect(pane.container.contains(pills[0] as never)).toBe(true);
  await pane.unmount();
  await other.unmount();
  await runtime.unmount();
}, 30_000);

test("a message box that is hidden leaves the pill to the window, and takes it back when shown", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const runtime = await mount(<ReadAloudRuntime />);
  const composer = await mount(<ReadAloudComposerSlot conversationId={CONV} />);
  const view = await mount(<Block conversationId={CONV} message={m} />);
  (composer.container as HTMLElement).style.display = "none";
  await pressed(view);
  await until(() => spoken.length > 0, "speaking");
  const pill = () => [...w.document.querySelectorAll("[data-cc-read-aloud]")];
  expect(pill()).toHaveLength(1);
  expect(composer.container.contains(pill()[0] as never)).toBe(false);
  (composer.container as HTMLElement).style.display = "";
  await until(() => pill().length === 1 && composer.container.contains(pill()[0] as never), "the box draws it");
  await view.unmount();
  await composer.unmount();
  await runtime.unmount();
}, 30_000);

test("the message box draws the slot first in what it shows above the box", async () => {
  const src = await Bun.file(new URL("../../MessageInput.tsx", import.meta.url)).text();
  expect(src).toMatch(/before=\{<>\s*<ReadAloudComposerSlot conversationId=\{conversationId\}/);
});

// 4. Loading.

test("while the service is slow the pill says loading, then reading, then loading again for the next part", async () => {
  const m = reply(1, LONG);
  seed("on", [m]);
  const { client, release } = slowConvex(2, [0, 1]);
  const runtime = await mount(<ReadAloudRuntime />, client);
  const view = await mount(<Block conversationId={CONV} message={m} />, client);
  await pressed(view);
  await until(() => vendorCalls.length === 1, "asked");
  const pill = () => w.document.querySelector("[data-cc-read-aloud]") as HTMLElement;
  expect(pill().textContent).toBe("Loading voice");
  expect(pill().getAttribute("aria-busy")).toBe("true");
  expect(pill().querySelector(".animate-spin")).not.toBeNull();
  await act(async () => release.get(0)!());
  await until(() => clips.length === 1, "the first part plays");
  expect(pill().textContent).toBe("Reading aloud");
  expect(pill().getAttribute("aria-busy")).toBe("false");
  expect(pill().querySelector(".animate-spin")).toBeNull();
  await act(async () => clips[0]!.ended());
  await until(() => pill()?.textContent === "Loading voice", "waiting for the next part");
  await act(async () => release.get(1)!());
  await until(() => clips.length === 2, "the next part plays");
  expect(pill().textContent).toBe("Reading aloud");
  await act(async () => clips[1]!.ended());
  await until(() => readAloudState().phase === "idle", "done");
  await view.unmount();
  await runtime.unmount();
}, 30_000);
