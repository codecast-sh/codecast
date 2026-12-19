"use client";

import type { KeyboardEvent, RefObject } from "react";
import { KeyCap } from "../KeyboardShortcutsHelp";

// The box for an answer in the person's own words. It is open before anyone
// clicks and sits ahead of the options (CC-design-5): the words are the
// answer, the options shortcuts beside them. Return sends; the card's key
// handler (decisionCardKeys, or the controls' own) acts on it, and `onKeyDown`
// is for a surface with no such handler.
export function OwnWordsBox({ boxRef, value, onChange, placeholder, onSend, onKeyDown, rows = 2, className = "mb-3" }: {
  boxRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  onSend: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  rows?: number;
  className?: string;
}) {
  return (
    <div className={className} data-own-words>
      <textarea
        ref={boxRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        rows={rows}
        placeholder={placeholder}
        aria-label={placeholder}
        className="w-full bg-sol-card border border-sol-border rounded px-2 py-1.5 text-sm text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-blue/50"
      />
      {value.trim() && (
        <button type="button" onClick={onSend} className="flex items-center gap-1.5 mt-1 text-meta text-sol-text-dim hover:text-sol-text">
          <KeyCap size="xs">return</KeyCap><span>send</span>
        </button>
      )}
    </div>
  );
}
