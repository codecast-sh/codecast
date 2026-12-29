// The overview's one toggle: a setting that holds across sessions, room made by
// closing what sits in its place, and a pane too narrow to dock it.
import { beforeEach, describe, expect, test } from "bun:test";
import { resolveOverviewOpen } from "../../lib/uiPrefDefaults";
import { useDiffViewerStore } from "../diffViewerStore";
import { selectCommentRailOpen, useInboxStore } from "../inboxStore";
import { declareViewNav } from "../viewNav";
import { OVERVIEW_MIN_W, TRANSCRIPT_COMFORT_W, TRANSCRIPT_MIN_W, overviewDockWidth, overviewPlace, overviewRoom, toggleOverview, useOverviewRailStore, viewedHasOverview } from "../overviewRailStore";

const rail = () => useOverviewRailStore.getState();
const open = () => resolveOverviewOpen(useInboxStore.getState().clientState.ui);
const view = (id: string | null) => {
  declareViewNav("gesture");
  useInboxStore.setState({ currentSessionId: id, viewingDismissedId: null } as any);
};
beforeEach(() => {
  useOverviewRailStore.setState({ peek: null, squeeze: false, shown: {} });
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "me" }, teams: [{ _id: "on", features: { session_overview: true } }, { _id: "off", features: { session_overview: false } }], sessions: { c1: { _id: "c1", team_id: "on" }, c2: { _id: "c2", team_id: "off" } }, clientState: { ...s.clientState, ui: { ...s.clientState.ui, overview_open: undefined } } }) as any);
  view("c1");
  useInboxStore.getState().setCommentRailOpen(false);
});

test("it docks at the person's width and leaves the conversation its room", () => {
  expect(overviewDockWidth(1200, 340)).toBe(340);
  expect(overviewDockWidth(TRANSCRIPT_COMFORT_W + 300, 340)).toBe(300);
  expect(overviewDockWidth(TRANSCRIPT_MIN_W + 300, 340)).toBe(300);
  expect(overviewDockWidth(TRANSCRIPT_MIN_W + OVERVIEW_MIN_W - 1, 340)).toBe(0);
});

test("a pane is wide only when the conversation stays comfortable beside it", () => {
  expect(overviewRoom(TRANSCRIPT_COMFORT_W + OVERVIEW_MIN_W)).toBe("wide");
  expect(overviewRoom(TRANSCRIPT_COMFORT_W + OVERVIEW_MIN_W - 1)).toBe("tight");
  expect(overviewRoom(TRANSCRIPT_MIN_W + OVERVIEW_MIN_W - 1)).toBe("none");
});

test("it docks on its own only in a wide pane, and comments always win", () => {
  const at = { open: true, peeking: false, squeeze: false, room: "wide" as const, commentsOpen: false };
  expect(overviewPlace(at)).toBe("docked");
  expect(overviewPlace({ ...at, open: false })).toBe("hidden");
  expect(overviewPlace({ ...at, room: "tight" })).toBe("hidden");
  expect(overviewPlace({ ...at, room: "tight", squeeze: true })).toBe("docked");
  expect(overviewPlace({ ...at, room: "tight", squeeze: true, open: false })).toBe("hidden");
  expect(overviewPlace({ ...at, room: "none", squeeze: true })).toBe("hidden");
  expect(overviewPlace({ ...at, room: "none", peeking: true })).toBe("over");
  expect(overviewPlace({ ...at, peeking: true, commentsOpen: true })).toBe("hidden");
});

describe("toggle", () => {
  test("where the session's workspace has it off, it touches nothing", () => {
    view("c2");
    useInboxStore.getState().setCommentRailOpen(true);
    useDiffViewerStore.getState().setDiffPanelOpen(true);
    toggleOverview();
    expect(selectCommentRailOpen(useInboxStore.getState())).toBe(true);
    expect(useDiffViewerStore.getState().diffPanelOpen).toBe(true);
    expect(useInboxStore.getState().clientState.ui?.overview_open).toBeUndefined();
    expect(rail()).toMatchObject({ peek: null, squeeze: false });
    expect(viewedHasOverview()).toBe(false);
    view(null);
    toggleOverview();
    expect(useDiffViewerStore.getState().diffPanelOpen).toBe(true);
    useDiffViewerStore.getState().setDiffPanelOpen(false);
  });
  test("open until closed, and the setting is one, not one per session", () => {
    expect(open()).toBe(true);
    rail().setShown("c1", { place: "docked", room: "wide" });
    toggleOverview();
    expect(open()).toBe(false);
    rail().setShown("c1", { place: "hidden", room: "wide" });
    toggleOverview();
    expect(open()).toBe(true);
  });
  test("opening it puts the comments and the diff away", () => {
    useInboxStore.getState().setCommentRailOpen(true);
    useDiffViewerStore.getState().setDiffPanelOpen(true);
    toggleOverview();
    expect(selectCommentRailOpen(useInboxStore.getState())).toBe(false);
    expect(useDiffViewerStore.getState().diffPanelOpen).toBe(false);
    expect(rail().peek).toBe("c1");
  });
  test("closing it over a narrow pane leaves the setting open for wide ones", () => {
    rail().setPeek("c1");
    rail().setShown("c1", { place: "over", room: "none" });
    toggleOverview();
    expect(rail().peek).toBeNull();
    expect(open()).toBe(true);
  });
  test("opened in a tight pane it docks there from then on, until closed in one", () => {
    rail().setShown("c1", { place: "hidden", room: "tight" });
    toggleOverview();
    expect(rail().squeeze).toBe(true);
    rail().setShown("c1", { place: "docked", room: "tight" });
    toggleOverview();
    expect(rail().squeeze).toBe(false);
    expect(open()).toBe(true);
  });
});
