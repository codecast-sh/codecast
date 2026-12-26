import type { MutableRefObject } from "react";
import { useMountEffect } from "./useMountEffect";
import { hasOpenModal, altChordDirection } from "../shortcuts";
import { keysOwnedElsewhere } from "../shortcuts/keyOwnership";
import type { PickerHandle } from "../components/conversation/types";

/**
 * The new-session surface's spatial ⌥-chords, capture-phase on window so they
 * work no matter what holds focus (textarea, toggle, body): ⌥↑ climbs to the
 * project picker; ⌥↓ drops to the agent row, committing the picker's
 * highlighted project on the way through. Self-gating: the listener exists only
 * while the surface is mounted. Chord resolution (including releasing ⌥←/⌥→
 * word jump to a text caret) lives in altChordDirection.
 */
export function useNewSessionChords(
  rootRef: MutableRefObject<HTMLElement | null>,
  projectsRef: MutableRefObject<PickerHandle | null>,
  agentsRef: MutableRefObject<PickerHandle | null>,
) {
  useMountEffect(() => {
    const onChord = (e: KeyboardEvent) => {
      // altChordDirection also releases ⌥←/⌥→ from a text caret (word jump).
      const dir = altChordDirection(e);
      if (!dir) return;
      // The compose dialog hosts this surface inside an aria-modal container —
      // a modal that CONTAINS us doesn't block the chords, only one stacked
      // above (draft confirm, settings) does.
      if (hasOpenModal(rootRef.current)) return;
      // An open menu's list (the model picker) owns ⌥↑/⌥↓: they reorder the row
      // under focus. It marks itself data-owns-keys, the shortcut system's
      // sign that a region outside this surface keeps its keys. ⌥←/⌥→ still
      // step the agent from there, the menu stays open on its models.
      if ((dir === "up" || dir === "down") && keysOwnedElsewhere(e.target, rootRef.current)) return;
      // Docked composers are non-modal and several mount at once, each with
      // this listener: only the one holding focus answers.
      const dock = rootRef.current?.closest('[role="dialog"]:not([aria-modal="true"])');
      if (dock && !dock.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      if (dir === "left" || dir === "right") {
        const delta: -1 | 1 = dir === "left" ? -1 : 1;
        if (projectsRef.current?.isOpen()) projectsRef.current.move?.(delta);
        else agentsRef.current?.move?.(delta);
      } else if (dir === "up") {
        if (!projectsRef.current?.isOpen()) projectsRef.current?.focus();
      } else {
        if (projectsRef.current?.isOpen()) projectsRef.current.commitAndClose?.();
        if (!agentsRef.current?.isOpen()) agentsRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onChord, true);
    return () => window.removeEventListener("keydown", onChord, true);
  });
}
