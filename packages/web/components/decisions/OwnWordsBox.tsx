"use client";

import type { RefObject } from "react";
import { KeyCap } from "../KeyboardShortcutsHelp";

// The decision card's typed-answer box, with the keys that send it beneath.
// The card's key handler (decisionCardKeys) acts on them; this only draws them.
export function OwnWordsBox({ boxRef, value, onChange, placeholder }: {
  boxRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
}) {
  return (
    <div className="mt-3">
      <textarea
        ref={boxRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        placeholder={placeholder}
        className="w-full bg-sol-card border border-sol-border rounded px-2 py-1.5 text-sm text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-blue/50"
      />
      <div className="flex items-center gap-2 mt-1 text-meta text-sol-text-dim">
        <KeyCap size="xs">return</KeyCap><span>send</span>
        <KeyCap size="xs">esc</KeyCap><span>cancel</span>
      </div>
    </div>
  );
}
