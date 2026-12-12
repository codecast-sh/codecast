"use client";

// /share-cursors — teammates' pointers on the sharer's own screen.
//
// The shell puts this page in a glass window exactly over what my screen
// share captures (electron shareCursors.js): a whole display, or one window's
// frame. It never takes focus or the mouse, and the capture leaves it out.
// All it does is draw what the shell sends: each cursor is a point normalized
// to the share's frame, and the window IS that frame, so the point is a plain
// fraction of the viewport. Same arrow as over a share tile (TeammateCursor).
// While the share is live it also draws a solid green border at the window's edge,
// so the sharer sees exactly what is going out.
//
// No auth and no sync: everything it shows arrives from the shell.
import { useRef, useState } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useDerivedSize } from "../../hooks/useDerivedSize";
import { onShareCursors, onShareFrame, type ShareCursor } from "../../lib/desktop";
import { TeammateCursor } from "../../components/calls/ScreenCursors";

export default function ShareCursorsPage() {
  const [cursors, setCursors] = useState<ShareCursor[]>([]);
  const [frame, setFrame] = useState<"screen" | "window" | null>(null);
  useWatchEffect(() => onShareCursors(setCursors), []);
  useWatchEffect(() => onShareFrame(setFrame), []);
  const rootRef = useRef<HTMLDivElement>(null);
  const size = useDerivedSize(rootRef, (w, h) => `${Math.round(w)}x${Math.round(h)}`, () => "0x0");
  const [w, h] = size.split("x").map(Number);
  return (
    <div ref={rootRef} className="fixed inset-0 overflow-hidden pointer-events-none" aria-hidden="true">
      {frame && (
        <div
          data-share-frame={frame}
          className="absolute inset-0"
          style={{
            // A shared window keeps macOS's rounded corners; a display is square.
            borderRadius: frame === "window" ? 12 : 0,
            // A solid green bar, as Zoom and Meet draw it: unmistakable at a glance.
            boxShadow: "inset 0 0 0 4px rgb(52, 199, 89)",
          }}
        />
      )}
      {cursors.map((c) => (
        <TeammateCursor key={c.id} identity={c.id} name={c.name} x={c.nx * w} y={c.ny * h} />
      ))}
    </div>
  );
}
