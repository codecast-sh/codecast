"use client";
// The ONE window-control cluster every stage pane shows: pin (what is opened
// goes beside it, lib/stage), expand (take the whole stage), then close — same icons, same order, same corner, whether the
// pane draws its own strip (PaneStrip) or hosts the buttons in a header it
// already has (the conversation header). Standardizing here is what keeps a
// split from reading as N different widgets glued together.

import { Maximize2, Pin, X } from "lucide-react";
import { ShortcutTooltip } from "../KeyboardShortcutsHelp";
import { useInboxStore } from "../../store/inboxStore";
import { canPin, findLeaf } from "../../store/stageSplit";

export function PaneControls({
  leafId,
  onExpand,
  onClose,
  expandTitle = "Take the whole stage",
  closeTitle = "Close pane",
}: {
  /** The split pane these control. Named: the cluster leads with its pin. */
  leafId?: string;
  onExpand?: () => void;
  onClose?: () => void;
  expandTitle?: string;
  closeTitle?: string;
}) {
  // undefined: nothing to pin (a solo tab, or an inbox pane: lib/stageSplit canPin).
  const pinned = useInboxStore((s) => {
    if (!leafId) return undefined;
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    const leaf = findLeaf(tab?.layout, leafId);
    return leaf && canPin(leaf) ? !!leaf.pinned : undefined;
  });
  if (!onExpand && !onClose) return null;
  const pinTitle = pinned ? "Unpin pane" : "Pin pane: what you open goes beside it";
  // Its own row: a host that lays it out as inline content would sit each
  // button on the text baseline, where its glyph's size moves it.
  return (
    <span className="flex shrink-0 items-center">
      {/* The three glyphs are sized to one 9px drawn height and a 1px stroke (the
          pinned pin draws heavier), so they read as one row. */}
      {leafId && pinned !== undefined && (
        <ShortcutTooltip label={pinTitle}>
          <button
            onClick={() => useInboxStore.getState().stageSetLeafPinned(leafId, !pinned)}
            className={`cc-panel__btn flex-shrink-0${pinned ? " is-on" : ""}`}
            aria-label={pinTitle}
            aria-pressed={pinned}
            data-pane-pin={pinned ? "on" : "off"}
          >
            <Pin size={11} className={pinned ? "-rotate-45" : undefined} absoluteStrokeWidth strokeWidth={pinned ? 1.25 : 1} />
          </button>
        </ShortcutTooltip>
      )}
      {onExpand && (
        <ShortcutTooltip label={expandTitle}>
          <button onClick={onExpand} className="cc-panel__btn flex-shrink-0" aria-label={expandTitle}>
            <Maximize2 size={12} absoluteStrokeWidth strokeWidth={1} />
          </button>
        </ShortcutTooltip>
      )}
      {onClose && (
        <ShortcutTooltip label={closeTitle}>
          <button onClick={onClose} className="cc-panel__btn is-close flex-shrink-0" aria-label={closeTitle}>
            <X size={18} absoluteStrokeWidth strokeWidth={1} />
          </button>
        </ShortcutTooltip>
      )}
    </span>
  );
}
