"use client";

import { Square, X } from "lucide-react";
import { DropdownMenuItem } from "../ui/dropdown-menu";

/** The Session menu's Stop turn (while a turn runs) and Done (owner). */
export function StopMenuItems({ onStop, onDone }: { onStop?: () => void; onDone?: () => void }) {
  return (
    <>
      {onStop && (
        <DropdownMenuItem onSelect={() => { setTimeout(onStop); }}>
          <Square className="w-3 h-3 mr-1.5 text-sol-red" />
          Stop turn
        </DropdownMenuItem>
      )}
      {onDone && (
        <DropdownMenuItem onSelect={() => { setTimeout(onDone); }} className="text-sol-red focus:text-sol-red">
          <X className="w-3 h-3 mr-1.5" />
          Done
        </DropdownMenuItem>
      )}
    </>
  );
}
