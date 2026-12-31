// Where the session overview is drawn right now, and the one toggle behind its
// button, its shortcut and its palette entry. Whether it is open is the
// person's own setting (clientState.ui.overview_open) and holds across sessions
// and devices. This store keeps what the screen adds to that: a tight pane,
// where it docks only once asked for on this device, and one too narrow to dock
// it at all, where asking lays it over that one conversation.
import { create } from "zustand";
import { sessionWorkspaceOf } from "../lib/sessionFlowWorkspace";
import { workspaceKeyHasFeatureIn } from "../lib/teamFeatureRule";
import { resolveOverviewOpen } from "../lib/uiPrefDefaults";
import { useDiffViewerStore } from "./diffViewerStore";
import { selectCommentRailOpen, useInboxStore } from "./inboxStore";

export const OVERVIEW_MIN_W = 280;
export const OVERVIEW_MAX_W = 560;
export const OVERVIEW_DEFAULT_W = 380;
/** Docking on its own, the overview leaves the conversation a width that reads comfortably and still shows its title. */
export const TRANSCRIPT_COMFORT_W = 600;
/** Docked because the person asked for it in a tight pane, it leaves the conversation at least this. */
export const TRANSCRIPT_MIN_W = 420;

/** What a pane holds: both at a comfortable width, both only by squeezing the conversation, or one at a time. */
export type OverviewRoom = "wide" | "tight" | "none";
export const overviewRoom = (pane: number): OverviewRoom => (pane >= OVERVIEW_MIN_W + TRANSCRIPT_COMFORT_W ? "wide" : pane >= OVERVIEW_MIN_W + TRANSCRIPT_MIN_W ? "tight" : "none");

/** How wide the overview docks in a pane: the person's width, less where the conversation needs the room, or 0 where it cannot dock. */
export function overviewDockWidth(pane: number, wanted: number): number {
  const room = overviewRoom(pane);
  return room === "none" ? 0 : Math.min(wanted, pane - (room === "wide" ? TRANSCRIPT_COMFORT_W : TRANSCRIPT_MIN_W));
}

export type OverviewPlace = "docked" | "over" | "hidden";

/** Docked on its own where the room is wide, in a tight pane only for someone who asked, and never beside the comments. */
export function overviewPlace(s: { open: boolean; peeking: boolean; squeeze: boolean; room: OverviewRoom; commentsOpen: boolean }): OverviewPlace {
  if (s.commentsOpen) return "hidden";
  if (s.room === "none") return s.peeking ? "over" : "hidden";
  return s.open && (s.room === "wide" || s.squeeze || s.peeking) ? "docked" : "hidden";
}

const SQUEEZE_KEY = "cc-overview-squeeze";
const readSqueeze = () => { try { return localStorage.getItem(SQUEEZE_KEY) === "1"; } catch { return false; } };

type OverviewRailState = {
  /** The conversation the person opened the overview on by hand. In a pane too narrow to dock it, it lies over that one. */
  peek: string | null;
  /** They opened it in a tight pane, so tight panes dock it on this device until they close it in one. */
  squeeze: boolean;
  /** Where each mounted conversation draws it, and the room it has. */
  shown: Record<string, { place: OverviewPlace; room: OverviewRoom }>;
  setPeek: (id: string | null) => void;
  setSqueeze: (on: boolean) => void;
  setShown: (id: string, at: { place: OverviewPlace; room: OverviewRoom } | null) => void;
};

export const useOverviewRailStore = create<OverviewRailState>((set) => ({
  peek: null,
  squeeze: readSqueeze(),
  shown: {},
  setPeek: (peek) => set({ peek }),
  setSqueeze: (squeeze) => {
    try { localStorage.setItem(SQUEEZE_KEY, squeeze ? "1" : "0"); } catch {}
    set({ squeeze });
  },
  setShown: (id, at) =>
    set((s) => {
      const had = s.shown[id];
      if (had?.place === at?.place && had?.room === at?.room) return s;
      const { [id]: _old, ...rest } = s.shown;
      return { shown: at ? { ...rest, [id]: at } : rest };
    }),
}));

/** The conversation on screen, as the comments toggle names it. */
export const viewedConversation = (s: { currentSessionId?: string | null; viewingDismissedId?: string | null }) => s.viewingDismissedId ?? s.currentSessionId ?? null;

/** Whether a session's workspace has the overview on, as the server asks it. */
export const overviewEnabled = (s: Parameters<typeof sessionWorkspaceOf>[0] & { teams: any[] }, id: string | null): boolean => !!id && workspaceKeyHasFeatureIn(s.teams, sessionWorkspaceOf(s, id), "session_overview");

/** The same for the conversation on screen, read now. */
export const viewedHasOverview = (): boolean => { const s = useInboxStore.getState(); return overviewEnabled(s, viewedConversation(s)); };

/** Show the overview, making room by closing what holds its place, or put it away. Nothing where its workspace has it off. */
export function toggleOverview(): void {
  const inbox = useInboxStore.getState();
  const rail = useOverviewRailStore.getState();
  const id = viewedConversation(inbox);
  if (!overviewEnabled(inbox, id)) return;
  const at = id ? rail.shown[id] : undefined;
  if (at && at.place !== "hidden") {
    rail.setPeek(null);
    // Closing it where it was a squeeze says nothing about panes with room for both.
    if (at.room === "wide") inbox.updateClientUI({ overview_open: false });
    else if (at.room === "tight") rail.setSqueeze(false);
    return;
  }
  const diff = useDiffViewerStore.getState();
  // The room is only the conversation's own once the diff beside it is gone.
  if (at?.room === "tight" && !diff.diffPanelOpen) rail.setSqueeze(true);
  if (selectCommentRailOpen(inbox)) inbox.setCommentRailOpen(false);
  if (diff.diffPanelOpen) diff.setDiffPanelOpen(false);
  rail.setPeek(id);
  if (!resolveOverviewOpen(inbox.clientState.ui)) inbox.updateClientUI({ overview_open: true });
}
