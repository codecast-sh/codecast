"use client";

import { isSessionPinned, toggleSessionPin } from "../../lib/sessionPins";
import { useCallback, useMemo } from "react";
import { useInboxStore } from "../../store/inboxStore";
import type { UserRest } from "@codecast/shared/contracts";
import { overlayConversationId } from "../../store/workspace";
import { tabShowsSession } from "../../store/stageSplit";
import {
  animatedCloseSessions,
  animatedHideSession,
  animatedSetSessionRest,
} from "../../store/undoActions";
import { checkMilestone } from "../../tips/useTips";
import { noteTriageKeyUse } from "./graduation";

export type TriageSource = "key" | "button";

// One implementation of the triage verbs, shared by the keyboard chords
// (shortcuts/actions.ts) and the triage bar's buttons. The two surfaces must
// never diverge: whatever a chord does to the focused row, the button does to
// the viewed row, including the advance to the next card, the fleet drill-in
// close, and the first-use milestones.
export function useTriageActions(isOnInboxPage: boolean) {
  // A triage verb that removes the row from its band finishes by closing the
  // fleet drill-in when it was the target: the board behind it is what shows
  // the result (the tile moves bands), and leaving the just-parked
  // conversation on top would hide exactly that. Returns true when it closed
  // one — that IS the advance for the board (setCurrentSession would leave
  // the board for the next row's conversation page).
  const closeOverlayIfCurrent = useCallback((id: string): boolean => {
    const store = useInboxStore.getState();
    if (overlayConversationId(store.workspace) !== id) return false;
    store.wsHide("secondary", { remember: false });
    return true;
  }, []);

  // Shared body of stash/close; the only difference is the mode. The teardown
  // a close asks for happens SERVER-side on the hide data transition
  // (dispatch.applyPatches), so neither caller asks for it.
  // `advance: false` acts on a row without moving the selection off the one
  // the user is viewing (a chord aimed at a hovered row, shortcuts/actions.ts).
  const hide = useCallback((id: string, mode: "stash" | "close", source: TriageSource = "key", advance = true) => {
    const store = useInboxStore.getState();
    if (mode === "stash") checkMilestone("m-first-stash");
    // A pane showing it keeps it, so nothing is selected in its place.
    if (advance && !isOnInboxPage && !tabShowsSession(store.tabs.find((t) => t.id === store.activeTabId), [id])) {
      const ordered = store.visualOrder();
      const idx = ordered.findIndex((s) => s._id === id);
      const next = ordered.slice(idx + 1).find((s) => s._id !== id)
        ?? ordered.find((s) => s._id !== id);
      if (next) store.selectPanelSession(next._id);
    }
    if (mode === "close") void animatedCloseSessions([id]);
    else animatedHideSession(id, mode);
    closeOverlayIfCurrent(id);
    if (source === "key") noteTriageKeyUse();
  }, [isOnInboxPage, closeOverlayIfCurrent]);

  // Defer and the rest verdicts (dormant / done / needs input) share one
  // shape: stamp the row, then advance the selection to the next row in
  // visual order (computed BEFORE the stamp — stamping reorders the list).
  const park = useCallback((id: string, verb: "defer" | UserRest, source: TriageSource = "key", advance = true) => {
    const store = useInboxStore.getState();
    const ordered = store.visualOrder();
    const idx = ordered.findIndex((s) => s._id === id);
    const next = ordered[idx + 1] ?? ordered.find((s) => s._id !== id);
    if (verb === "defer") store.deferSession(id);
    else animatedSetSessionRest(id, verb);
    if (!closeOverlayIfCurrent(id) && next && advance) {
      if (isOnInboxPage) store.setCurrentSession(next._id);
      else store.selectPanelSession(next._id);
    }
    if (source === "key") noteTriageKeyUse();
  }, [isOnInboxPage, closeOverlayIfCurrent]);

  const pin = useCallback((id: string) => {
    const state = useInboxStore.getState();
    if (!isSessionPinned(state, id)) checkMilestone("m-first-pin");
    toggleSessionPin(id);
  }, []);

  // Dim leaves the row where it is, so nothing advances.
  const dim = useCallback((id: string, source: TriageSource = "key") => {
    useInboxStore.getState().dimSession(id);
    if (source === "key") noteTriageKeyUse();
  }, []);

  const label = useCallback((id: string) => {
    const store = useInboxStore.getState();
    const session = store.sessions[id] ?? store.conversations[id];
    if (session) store.openPalette({ targets: [session], targetType: "session", mode: "bucket" });
  }, []);

  return useMemo(() => ({ hide, park, pin, dim, label, closeOverlayIfCurrent }),
    [hide, park, pin, dim, label, closeOverlayIfCurrent]);
}
