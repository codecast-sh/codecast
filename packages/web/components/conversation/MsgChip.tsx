"use client";

import type { ReactNode } from "react";

/** The chip that jumps to the message a line rests on: the `msg N` Ask this
 *  session draws in its answers, and the "Since you looked" bullets. */
export function MsgChip({ messageId, onJump, children }: { messageId: string; onJump: (messageId: string) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      data-cite-id={messageId}
      onClick={() => onJump(messageId)}
      className="inline-flex items-baseline mx-[1px] px-1 rounded border border-sol-cyan/30 bg-sol-cyan/10 text-sol-cyan font-mono text-[length:max(0.85em,11px)] leading-snug hover:bg-sol-cyan/20 hover:border-sol-cyan/60 transition-colors cursor-pointer whitespace-nowrap"
      title="Jump to this message"
    >
      {children}
    </button>
  );
}
