"use client";

import { OctagonX, Square } from "lucide-react";
import { DropdownMenuItem } from "../ui/dropdown-menu";

/** The Session menu's Stop turn (while a turn runs) and Force stop… (owner). */
export function StopMenuItems({ onStop, onForceStop }: { onStop?: () => void; onForceStop?: () => void }) {
  return (
    <>
      {onStop && (
        <DropdownMenuItem onSelect={() => { setTimeout(onStop); }}>
          <Square className="w-3 h-3 mr-1.5 text-sol-red" />
          Stop turn
        </DropdownMenuItem>
      )}
      {onForceStop && (
        <DropdownMenuItem onSelect={() => { setTimeout(onForceStop); }} className="text-sol-red focus:text-sol-red">
          <OctagonX className="w-3 h-3 mr-1.5" />
          Force stop…
        </DropdownMenuItem>
      )}
    </>
  );
}
