// Find in note (Cmd+F while the vault tab is visible): highlights every match
// inside the rendered note and steps through them. It searches the rendered
// text rather than the markdown source, so callouts, tables and embeds are
// searchable exactly as they appear. Matches are Ranges painted through the
// CSS Highlight API (lib/textFind): React owns the note's text nodes, and a
// find that split them into <mark> wrappers left React holding nodes no longer
// in the page, so the note's next re-render threw "removeChild: The node to be
// removed is not a child of this node" and took the pane down.

import { memo, useCallback, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { findTextRanges, setHighlight } from "../../lib/textFind";
import { scrollIntoContainer } from "../../lib/scrollWithin";

const HIGHLIGHT = "vault-find-hit";
const CURRENT = "vault-find-current";

function clearHighlights() {
  setHighlight(HIGHLIGHT, []);
  setHighlight(CURRENT, []);
}

export const VaultFindBar = memo(function VaultFindBar({
  scopeSelector = "[data-vault-note-scroll]",
  onClose,
}: {
  scopeSelector?: string;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const [current, setCurrent] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const currentRef = useRef(0);

  const focusMatch = useCallback((index: number, scroll = true) => {
    const ranges = rangesRef.current;
    const wrapped = ranges.length ? ((index % ranges.length) + ranges.length) % ranges.length : 0;
    currentRef.current = wrapped;
    setCurrent(wrapped);
    setHighlight(CURRENT, ranges[wrapped] ? [ranges[wrapped]] : []);
    const el = ranges[wrapped]?.startContainer.parentElement;
    if (scroll && el) scrollIntoContainer(el, { block: "center", smooth: true });
  }, []);

  // Search on every query change, and again whenever the note under the find
  // changes (a live edit, a toggled task): the Ranges point at the old text
  // nodes, so they are rebuilt and the current match holds its place.
  useWatchEffect(() => {
    const root = document.querySelector(scopeSelector);
    const q = query.trim();
    if (!root || !q) {
      rangesRef.current = [];
      clearHighlights();
      setCount(0);
      setCurrent(0);
      return;
    }
    const search = (fresh: boolean) => {
      const ranges = findTextRanges(root, q);
      rangesRef.current = ranges;
      setCount(ranges.length);
      setHighlight(HIGHLIGHT, ranges);
      focusMatch(fresh ? 0 : Math.min(currentRef.current, Math.max(0, ranges.length - 1)), fresh);
    };
    search(true);
    const observer = new MutationObserver(() => search(false));
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      clearHighlights();
    };
  }, [query, scopeSelector, focusMatch]);

  useWatchEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  return (
    <div
      className="absolute top-2 right-4 z-20 flex items-center gap-1 rounded-md border border-sol-border/50 bg-sol-card shadow-lg px-2 py-1"
      data-owns-keys
    >
      <input
        ref={inputRef}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            focusMatch(current + (e.shiftKey ? -1 : 1));
          }
        }}
        placeholder="Find in note"
        spellCheck={false}
        className="w-44 bg-transparent text-[12px] text-sol-text placeholder:text-sol-text-dim outline-none"
      />
      <span className="text-meta text-sol-text-dim tabular-nums w-14 text-right">
        {count ? `${current + 1}/${count}` : query ? "0/0" : ""}
      </span>
      <button
        type="button"
        onClick={() => focusMatch(current - 1)}
        className="text-sol-text-dim hover:text-sol-text disabled:opacity-30"
        disabled={!count}
        aria-label="Previous match"
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => focusMatch(current + 1)}
        className="text-sol-text-dim hover:text-sol-text disabled:opacity-30"
        disabled={!count}
        aria-label="Next match"
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      <span className="text-meta text-sol-text-dim ml-0.5">
        <KeyCap size="xs">esc</KeyCap>
      </span>
      <button type="button" onClick={onClose} className="text-sol-text-dim hover:text-sol-text" aria-label="Close find">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
});
