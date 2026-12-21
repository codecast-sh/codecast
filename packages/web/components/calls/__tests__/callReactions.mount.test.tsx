import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { RoomEvent } from "livekit-client";
import {
  CALL_REACTIONS,
  CALL_REACTION_TOPIC,
  decodeCallReaction,
  encodeCallReaction,
} from "@codecast/shared/contracts/callReactions";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// Reactions on the stage: drawn on the person who sent them, sent from the
// tray or a number key, and never by a key that belongs to a text field.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  // Radix (the header card's popover) makes its own events.
  CustomEvent: dom.window.CustomEvent,
  NodeFilter: dom.window.NodeFilter,
  HTMLInputElement: dom.window.HTMLInputElement,
  MutationObserver: dom.window.MutationObserver,
  DocumentFragment: dom.window.DocumentFragment,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});
const { createRoot } = await import("react-dom/client");
const { bindCallReactions, reactionForKeyEvent, resetCallReactions } = await import("../../../lib/calls/callReactions");
const { PersonReactions, ReactionControl } = await import("../CallReactions");
const { GridStage } = await import("../StageViews");
const { StageHostProvider } = await import("../stageHost");

function fakeRoom() {
  const handlers = new Map<string, Array<(...a: any[]) => void>>();
  const published: Uint8Array[] = [];
  const room: any = {
    on(ev: string, fn: (...a: any[]) => void) {
      handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
      return room;
    },
    localParticipant: { identity: "u-me", name: "Me", publishData: async (p: Uint8Array) => void published.push(p) },
  };
  const emit = (ev: string, ...a: any[]) => (handlers.get(ev) ?? []).forEach((fn) => fn(...a));
  return {
    room,
    emit,
    published,
    hear: (identity: string, emoji: string, id: string) =>
      emit(RoomEvent.DataReceived, encodeCallReaction({ t: "reaction", e: emoji as any, id }), { identity, name: identity }, undefined, CALL_REACTION_TOPIC),
  };
}

let room = fakeRoom();
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function mount(node: React.ReactNode) {
  room = fakeRoom();
  bindCallReactions(room.room);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root!.render(node));
  return container;
}
const key = (k: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) =>
  act(async () => {
    target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  });
const click = (el: Element) => act(async () => el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
const sentEmoji = () => room.published.map((p) => decodeCallReaction(p)?.e);

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  room.emit(RoomEvent.Disconnected);
  resetCallReactions();
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("a reaction lands on the person who sent it, and a run of one is counted", async () => {
  const c = await mount(
    <div>
      <PersonReactions identity="u-maya" variant="tile" />
      <PersonReactions identity="u-jon" variant="face" />
      <PersonReactions identity="u-ada" variant="inline" />
    </div>,
  );
  expect(c.querySelector("[data-reactions-of]")).toBeNull();
  await act(async () => {
    room.hear("u-maya", "👏", "a");
    room.hear("u-maya", "👏", "b");
    room.hear("u-ada", "🔥", "c");
  });
  const maya = c.querySelector('[data-reactions-of="u-maya"]')!;
  expect(maya.querySelectorAll(".call-rx-float")).toHaveLength(2);
  expect(maya.querySelector(".call-rx-badge")!.textContent).toBe("👏×2");
  // A row has a line above it for an emoji to land on: the badge alone.
  const ada = c.querySelector('[data-reactions-of="u-ada"]')!;
  expect(ada.querySelector(".call-rx-float")).toBeNull();
  expect(ada.querySelector(".call-rx-badge")!.textContent).toBe("🔥");
  expect(c.querySelector('[data-reactions-of="u-jon"]')).toBeNull();
});

test("a tile that mounts mid stay picks a reaction up where it is, and one that has flown stays down", async () => {
  room = fakeRoom();
  const { drawCallReaction } = await import("../../../lib/calls/callReactionStore");
  const now = Date.now();
  drawCallReaction({ id: "flown", identity: "u-maya", name: "Maya", emoji: "👏", at: now - 3000 });
  drawCallReaction({ id: "rising", identity: "u-maya", name: "Maya", emoji: "👏", at: now - 1000 });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root!.render(<PersonReactions identity="u-maya" variant="tile" />));
  const floats = [...container.querySelectorAll<HTMLElement>(".call-rx-float")];
  expect(floats).toHaveLength(1);
  const delay = Number(floats[0]!.style.animationDelay.replace("ms", ""));
  expect(delay).toBeLessThanOrEqual(-1000);
  expect(delay).toBeGreaterThan(-1500);
  // The badge counts both and carries on from the newer one's age.
  const badge = container.querySelector<HTMLElement>(".call-rx-badge")!;
  expect(badge.textContent).toBe("👏×2");
  expect(Number(badge.style.getPropertyValue("--rx-age").replace("ms", ""))).toBeGreaterThanOrEqual(1000);
});

test("every voice cell of the grid draws its own person's reactions", async () => {
  const roster = [
    { user_id: "u-maya", user_name: "Maya" },
    { user_id: "u-jon", user_name: "Jon" },
  ];
  const c = await mount(
    <StageHostProvider value={{ getRoom: () => null }}>
      <GridStage roster={roster} cameras={[]} screens={[]} speaking={new Set()} />
    </StageHostProvider>,
  );
  await act(async () => room.hear("u-jon", "😂", "a"));
  const marks = [...c.querySelectorAll("[data-reactions-of]")].map((el) => el.getAttribute("data-reactions-of"));
  expect(marks).toEqual(["u-jon"]);
});

test("someone sharing their screen wears their reaction on it as a badge, and nothing flies over what they show", async () => {
  const track = { sid: "s", attach() {}, detach() {}, on() {}, off() {} };
  const share = { key: "u-sam:screen", identity: "u-sam", name: "Sam", kind: "screen", track, isLocal: false } as any;
  const c = await mount(
    <StageHostProvider value={{ getRoom: () => null }}>
      <GridStage roster={[]} cameras={[]} screens={[share]} speaking={new Set()} />
    </StageHostProvider>,
  );
  await act(async () => room.hear("u-sam", "🎉", "a"));
  const on = c.querySelector('[data-reactions-of="u-sam"]')!;
  expect(on.querySelector(".call-rx-badge")!.textContent).toBe("🎉");
  expect(on.querySelector(".call-rx-float")).toBeNull();
});

test("two controls on the page say a reaction once between them, and the second takes over when the first goes", async () => {
  const { ReactionAnnouncer } = await import("../CallReactions");
  const Page = ({ first }: { first: boolean }) => (
    <div>
      {first && <div data-a><ReactionAnnouncer /></div>}
      <div data-b><ReactionAnnouncer /></div>
    </div>
  );
  const c = await mount(<Page first />);
  await act(async () => room.hear("u-maya", "🔥", "a"));
  const said = () => [...c.querySelectorAll("[aria-live]")].map((el) => el.textContent);
  expect(said()).toEqual(["u-maya reacted: Fire", ""]);
  await act(async () => root!.render(<Page first={false} />));
  expect(said()).toEqual(["u-maya reacted: Fire"]);
});

test("the tray sends on a press and stays open for the next one", async () => {
  const c = await mount(<ReactionControl />);
  expect(c.querySelector('[role="toolbar"]')).toBeNull();
  await click(c.querySelector('button[aria-label="React"]')!);
  const picks = [...c.querySelectorAll('[role="toolbar"] button')];
  expect(picks.map((b) => b.querySelector("span")!.textContent)).toEqual([...CALL_REACTIONS]);
  // Each wears the key that sends it.
  expect(picks.map((b) => b.querySelector("kbd")!.textContent)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  await click(picks[4]!);
  await click(picks[4]!);
  expect(sentEmoji()).toEqual(["👏", "👏"]);
  expect(c.querySelector('[role="toolbar"]')).not.toBeNull();
  // My own is not read back to me: the button said what it was.
  expect(c.querySelector("[aria-live]")!.textContent).toBe("");
  // Somebody else's is, by who and what, never the glyph.
  await act(async () => room.hear("u-maya", "🔥", "a"));
  expect(c.querySelector("[aria-live]")!.textContent).toBe("u-maya reacted: Fire");
  await click(picks[4]!);
  expect(c.querySelector("[aria-live]")!.textContent).toBe("u-maya reacted: Fire");
});

test("Escape shuts the tray and goes no further, so the stage behind it stays open", async () => {
  const c = await mount(<ReactionControl />);
  await click(c.querySelector('button[aria-label="React"]')!);
  let reached = 0;
  const behind = (e: Event) => {
    if (!e.defaultPrevented) reached++;
  };
  window.addEventListener("keydown", behind);
  await key("Escape");
  window.removeEventListener("keydown", behind);
  expect(c.querySelector('[role="toolbar"]')).toBeNull();
  expect(reached).toBe(0);
});

test("a number key sends with the tray shut, and never out of a field", async () => {
  const c = await mount(
    <div>
      <input data-field />
      <ReactionControl />
    </div>,
  );
  await key("1");
  await key("5");
  expect(sentEmoji()).toEqual(["👍", "👏"]);
  await key("3", c.querySelector("[data-field]")!);
  await key("2", document.body, { metaKey: true });
  await key("9");
  await key("a");
  expect(sentEmoji()).toEqual(["👍", "👏"]);
});

test("a digit pressed on the stage reacts, and never answers a decision card on the page it covers", async () => {
  // The decisions page keeps its first card keyed while the stage is over it.
  const { DecisionAnswerControls } = await import("../../decisions/DecisionAnswerControls");
  const answers: unknown[] = [];
  const decision = { _id: "d1", category: "product", options: [{ label: "Ship it" }, { label: "Hold" }] } as any;
  const Page = ({ stage }: { stage: boolean | "resting" }) => (
    <div>
      <DecisionAnswerControls decision={decision} onAnswer={(a: unknown) => void answers.push(a)} keys />
      {stage && <ReactionControl disabled={stage === "resting"} />}
    </div>
  );
  // The card alone takes its digit: the control this pairs with is live.
  await mount(<Page stage={false} />);
  await key("1");
  expect(answers).toHaveLength(1);
  expect(sentEmoji()).toEqual([]);
  // A shortcut of the page, and a listener that ignores defaultPrevented.
  let page = 0;
  const behind = () => void page++;
  window.addEventListener("keydown", behind, true);
  document.addEventListener("keydown", behind);
  await act(async () => root!.render(<Page stage />));
  await key("1");
  await key("2");
  expect(sentEmoji()).toEqual(["👍", "❤️"]);
  expect(answers).toHaveLength(1);
  expect(page).toBe(0);
  // A key that is no reaction is still the page's.
  await key("j");
  expect(page).toBe(2);
  // A stage with no room keeps the digits and sends nothing.
  await act(async () => root!.render(<Page stage="resting" />));
  await key("1");
  expect(sentEmoji()).toEqual(["👍", "❤️"]);
  expect(answers).toHaveLength(1);
  // Stage shut: the card has its keys back.
  await act(async () => root!.render(<Page stage={false} />));
  await key("2");
  expect(answers).toHaveLength(2);
  window.removeEventListener("keydown", behind, true);
  document.removeEventListener("keydown", behind);
});

test("the header card's tray takes its digits while focus is in it, ahead of a decision card on the page", async () => {
  const { DecisionAnswerControls } = await import("../../decisions/DecisionAnswerControls");
  const { CardReactionButton } = await import("../../faces/FaceReactions");
  const answers: unknown[] = [];
  const decision = { _id: "d1", category: "product", options: [{ label: "Ship it" }, { label: "Hold" }] } as any;
  const c = await mount(
    <div>
      <DecisionAnswerControls decision={decision} onAnswer={(a: unknown) => void answers.push(a)} keys />
      <CardReactionButton />
    </div>,
  );
  await click(c.querySelector('[data-card-action="react"]')!);
  const pick = document.querySelector('[role="toolbar"] button')!;
  expect(pick).not.toBeNull();
  await key("5", pick);
  expect(sentEmoji()).toEqual(["👏"]);
  expect(answers).toHaveLength(0);
  // Focus on the page: the digit is the page's, as with no card at all.
  await key("1");
  expect(sentEmoji()).toEqual(["👏"]);
  expect(answers).toHaveLength(1);
});

test("a dialog open over the stage keeps its keys", async () => {
  const c = await mount(
    <div>
      <div aria-modal="true"><button data-in-dialog /></div>
      <ReactionControl />
    </div>,
  );
  await key("1", c.querySelector("[data-in-dialog]")!);
  expect(sentEmoji()).toEqual([]);
});

test("a resting stage has no reactions to send", async () => {
  const c = await mount(<ReactionControl disabled />);
  await key("1");
  await click(c.querySelector('button[aria-label="React"]')!);
  expect(sentEmoji()).toEqual([]);
  expect(c.querySelector('[role="toolbar"]')).toBeNull();
});

test("which key presses are reactions", () => {
  const body = document.body;
  expect(reactionForKeyEvent({ key: "4", target: body })).toBe("🎉");
  expect(reactionForKeyEvent({ key: "4", target: body, repeat: true })).toBeNull();
  expect(reactionForKeyEvent({ key: "4", target: body, ctrlKey: true })).toBeNull();
  expect(reactionForKeyEvent({ key: "4", target: body, defaultPrevented: true })).toBeNull();
  const owned = document.createElement("div");
  owned.setAttribute("data-owns-keys", "");
  const inside = owned.appendChild(document.createElement("span"));
  expect(reactionForKeyEvent({ key: "4", target: inside })).toBeNull();
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  expect(reactionForKeyEvent({ key: "4", target: editor })).toBeNull();
  // A key that is no reaction never looks at the DOM (the typing budget).
  let asked = 0;
  const field = { isContentEditable: false, closest: () => (asked++, null) } as unknown as EventTarget;
  expect(reactionForKeyEvent({ key: "a", target: field })).toBeNull();
  expect(reactionForKeyEvent({ key: "Enter", target: field })).toBeNull();
  expect(asked).toBe(0);
  expect(reactionForKeyEvent({ key: "4", target: field })).toBe("🎉");
  expect(asked).toBe(1);
});
