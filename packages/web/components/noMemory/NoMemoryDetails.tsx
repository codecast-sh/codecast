"use client";
// The full words of a session without memory, opened on demand from the composer's line and from the header mark: what is turned
// off for the agent, what is not, and that it is not a sandbox (words from the daemon's own table, contracts/noMemoryWords).
import type { ReactNode } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { useNoMemoryWords } from "../../hooks/useNoMemory";

export function NoMemoryDetails({ agentType, children, className }: { agentType: string | null | undefined; children: ReactNode; className?: string }) {
  const words = useNoMemoryWords(agentType);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={className} data-no-memory-details>{children}</button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-1.5 p-3 text-meta text-sol-text-dim" data-no-memory-popover>
        {words.details.map((line) => <p key={line}>{line}</p>)}
      </PopoverContent>
    </Popover>
  );
}
