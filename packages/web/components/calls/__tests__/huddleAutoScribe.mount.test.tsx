import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// "Invite Scribe to every huddle": seated in a huddle of a workspace where it
// is on, this client asks for Scribe once per call, as an automatic invite
// (the server refuses one after a removal: transcripts.scribe.test), and
// never where it is off, in a recording, or as a guest.

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

let live: any = null;
// What the call's Scribe status reads (useScribe): a successful invite makes
// it "listening", as the server's route would.
let scribeStatus: "absent" | "joining" | "listening" = "absent";
let inviteOutcome: "seated" | "taken" | "failed" = "seated";
const invite = mock(async (opts?: { auto?: boolean; onFailed?: () => void }) => {
  if (inviteOutcome === "seated") scribeStatus = "listening";
  if (inviteOutcome === "failed") opts?.onFailed?.();
  return inviteOutcome === "seated";
});
const realQuery = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...realQuery, useQueryNoThrow: (_q: unknown, args: unknown) => ({ data: args === "skip" ? undefined : live }) }));
// The walkie engine's status, as a test sets it: a listening seat or none.
let walkieRoom: { key: string; mode: "burst" | "listen" | "call"; since: number } | null = null;
const realWalkie = { ...(await import("../../../lib/calls/walkie")) };
const walkieListeners = new Set<() => void>();
let walkieStatus = { ...realWalkie.getWalkieStatus(), liveRoom: walkieRoom };
mock.module("../../../lib/calls/walkie", () => ({
  ...realWalkie,
  getWalkieStatus: () => walkieStatus,
  subscribeWalkie: (fn: () => void) => (walkieListeners.add(fn), () => void walkieListeners.delete(fn)),
}));
const setWalkie = (room: typeof walkieRoom) => {
  walkieRoom = room;
  walkieStatus = { ...walkieStatus, liveRoom: room };
  walkieListeners.forEach((fn) => fn());
};
const realScribe = { ...(await import("../useScribe")) };
mock.module("../useScribe", () => ({ ...realScribe, useScribe: () => ({ present: scribeStatus !== "absent", status: scribeStatus, invite, remove: () => {} }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { HuddleAutoScribe } = await import("../HuddleAutoScribe");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const seat = (roomKey: string | null) =>
  useInboxStore.setState((s: any) => ({ call: { ...s.call, roomKey, phase: roomKey ? "connected" : "idle" } }));
const liveCall = (id: string, team = "t1") => {
  scribeStatus = "absent";
  return { transcript_id: id, team_id: team, routes: [], scribe_claim: null };
};

test("invites once per call where the workspace asks for it, and not elsewhere", async () => {
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "u1" }, clientState: { ...s.clientState, ui: { huddleAutoScribe: { "team:t1": true, "team:t2": false } } } }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => act(() => root.render(<HuddleAutoScribe />));

  seat("channel:a");
  live = liveCall("call-1");
  await render();
  expect(invite).toHaveBeenCalledTimes(1);
  expect(invite.mock.calls[0][0]?.auto).toBe(true);
  // The same call, rendered again and rejoined: no second invite.
  await render();
  seat(null);
  await render();
  seat("channel:a");
  await render();
  expect(invite).toHaveBeenCalledTimes(1);

  // A new call in the same room: one more.
  live = liveCall("call-2");
  await render();
  expect(invite).toHaveBeenCalledTimes(2);

  // A huddle in a workspace where it is off: none.
  seat("channel:b");
  live = liveCall("call-3", "t2");
  await render();
  expect(invite).toHaveBeenCalledTimes(2);

  // Turned on mid-call: that call gets its invite.
  await act(() => useInboxStore.getState().updateClientUI({ huddleAutoScribe: { "team:t1": true, "team:t2": true } }));
  expect(invite).toHaveBeenCalledTimes(3);

  // A recording is no huddle: nothing, whatever its transcript says.
  seat("rec:abcdef123456");
  live = liveCall("call-rec");
  await render();
  seat("meet:abcdef123456");
  live = liveCall("call-meet");
  await render();
  expect(invite).toHaveBeenCalledTimes(3);

  // A solo huddle bills to a team it borrowed, but asks by the person's own
  // setting: the team's says nothing about it.
  seat("dm:u1");
  live = { ...liveCall("call-solo", "t1"), personal: true };
  await act(() => useInboxStore.getState().updateClientUI({ huddleAutoScribe: { "team:t1": false, "user:u1": true } }));
  await render();
  expect(invite).toHaveBeenCalledTimes(4);
  seat("dm:u1");
  live = { ...liveCall("call-solo-2", "t1"), personal: true };
  await act(() => useInboxStore.getState().updateClientUI({ huddleAutoScribe: { "team:t1": true, "user:u1": false } }));
  await render();
  expect(invite).toHaveBeenCalledTimes(4);

  // Nor does a guest's seat ask.
  useInboxStore.setState({ currentUser: { _id: "guest:g1" } } as any);
  seat("channel:c");
  live = liveCall("call-guest");
  await render();
  expect(invite).toHaveBeenCalledTimes(4);
  await act(() => root.unmount());
});

test("a workspace nobody set invites Scribe by default", async () => {
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "u1" }, clientState: { ...s.clientState, ui: {} } }));
  invite.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  seat("channel:d");
  live = liveCall("call-default", "t9");
  await act(() => root.render(<HuddleAutoScribe />));
  expect(invite).toHaveBeenCalledTimes(1);
  expect(invite.mock.calls[0][0]?.auto).toBe(true);
  await act(() => root.unmount());
});

test("a walkie's listening seat never asks; stepping in for real does", async () => {
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "u1" }, clientState: { ...s.clientState, ui: { huddleAutoScribe: { "team:t1": true } } } }));
  invite.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => act(() => root.render(<HuddleAutoScribe />));

  // A teammate's burst is playing: the walkie took the seat, connected.
  setWalkie({ key: "channel:w", mode: "listen", since: 1 });
  seat("channel:w");
  live = liveCall("call-walkie");
  await render();
  expect(invite).toHaveBeenCalledTimes(0);
  // Join live: the same room is now a call this person joined.
  await act(() => setWalkie({ key: "channel:w", mode: "call", since: 1 }));
  expect(invite).toHaveBeenCalledTimes(1);
  setWalkie(null);
  await act(() => root.unmount());
});

test("asks again when the slot opens because another window failed to seat Scribe, and stands back after its own failure", async () => {
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "u1" }, clientState: { ...s.clientState, ui: {} } }));
  invite.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => act(() => root.render(<HuddleAutoScribe />));

  // Another window won the race: this one is told Scribe is joining.
  inviteOutcome = "taken";
  seat("channel:r");
  live = liveCall("call-race");
  await render();
  expect(invite).toHaveBeenCalledTimes(1);
  scribeStatus = "joining";
  live = { ...live };
  await render();
  expect(invite).toHaveBeenCalledTimes(1);

  // That window's spawn failed and it gave the slot back: this one asks.
  inviteOutcome = "seated";
  scribeStatus = "absent";
  live = { ...live };
  await render();
  expect(invite).toHaveBeenCalledTimes(2);
  live = { ...live };
  await render();
  expect(invite).toHaveBeenCalledTimes(2);

  // This window's own claim fails: it does not try again on this call.
  inviteOutcome = "failed";
  seat("channel:f");
  live = liveCall("call-fail");
  await render();
  expect(invite).toHaveBeenCalledTimes(3);
  scribeStatus = "joining";
  live = { ...live };
  await render();
  scribeStatus = "absent";
  live = { ...live };
  await render();
  expect(invite).toHaveBeenCalledTimes(3);

  // Somebody removed Scribe: no automatic invite, whatever the status says.
  inviteOutcome = "seated";
  seat("channel:x");
  live = { ...liveCall("call-removed"), scribe_claim: { by: "u2", at: 1, removed: true } };
  await render();
  expect(invite).toHaveBeenCalledTimes(3);
  await act(() => root.unmount());
});

// Every window that can hold a seat asks. On the desktop the call lives in the
// call panel window (the voice host, or the panel a call was handed to); the
// main window only mirrors it, so its store never reads connected. Without the
// panel mounting the rule, desktop huddles transcribed but never got Scribe or
// a board (cl-279, cl-281).
test("the main app and the desktop call panel both mount the rule", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (f: string) => readFileSync(`${import.meta.dir}/../../../${f}`, "utf8");
  expect(read("components/calls/CallSyncEffects.tsx")).toContain("<HuddleAutoScribe />");
  expect(read("app/call-panel/page.tsx")).toContain("<HuddleAutoScribe />");
});
