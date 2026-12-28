import { afterEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { isSessionPinned, toggleSessionPin } from "../sessionPins";
import { sessionVerbAccess } from "../sessionVerbAccess";
import { pinApp } from "../sidebarPins";

const ME = "me000000000000000000000000000000";
const THEIRS = "jx700000000000000000000000000001";
const MINE = "jx700000000000000000000000000002";
const before = useInboxStore.getState();
afterEach(() => useInboxStore.setState(before, true));

const seed = () => useInboxStore.setState({
  currentUser: { _id: ME } as any,
  sessions: { [THEIRS]: { _id: THEIRS, user_id: "teammate", title: "Job search" }, [MINE]: { _id: MINE, user_id: ME, title: "Mine" } } as any,
  conversations: {},
  clientState: { ...before.clientState, ui: { ...before.clientState.ui, sidebar_pins: [] } } as any,
});

describe("Pin session", () => {
  test("a teammate's session pins to my sidebar and leaves its owner's inbox alone", () => {
    seed();
    toggleSessionPin(THEIRS);
    const s = useInboxStore.getState();
    expect(s.clientState.ui?.sidebar_pins).toEqual([{ kind: "session", id: THEIRS, label: "Job search" }]);
    expect(isSessionPinned(s, THEIRS)).toBe(true);
    expect(s.sessions[THEIRS]!.is_pinned).toBeFalsy();
    toggleSessionPin(THEIRS);
    expect(isSessionPinned(useInboxStore.getState(), THEIRS)).toBe(false);
  });
  test("my own session pins in the inbox, as before", () => {
    seed();
    toggleSessionPin(MINE);
    const s = useInboxStore.getState();
    expect(s.sessions[MINE]!.is_pinned).toBe(true);
    expect(s.clientState.ui?.sidebar_pins).toEqual([]);
  });
  test("a pinned session shows in the main window's rail", () => {
    expect(pinApp({ kind: "session", id: THEIRS })).toBeNull();
  });
});

test("the header reads the same access from the conversation alone", () => {
  expect(sessionVerbAccess(null, { user_id: "teammate", is_own: false, access_level: "team" }, ME)).toEqual({ triage: false, control: false, annotate: true });
  expect(sessionVerbAccess(null, { user_id: "teammate", is_own: false, access_level: "shared" }, ME).annotate).toBe(false);
  expect(sessionVerbAccess(null, { user_id: ME, is_own: true }, ME)).toEqual({ triage: true, control: true, annotate: true });
  expect(sessionVerbAccess(null, { user_id: ME, is_own: true }, null).annotate).toBe(false);
});
