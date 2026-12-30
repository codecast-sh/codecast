"use client";

import { SOL } from "../../../blog/blogChrome";
import { Stage, t } from "../../../blog/figureKit";
import { Arrow, Sheet } from "../figureParts";

/** Figures for the messaging guide: where the inbox gestures move a session. */

// ─── The inbox gestures ────────────────────────────────────────────────────

/** Where a session sits in the human's inbox, and what moves it. */
export function InboxGesturesFigure() {
  const node = (x: number, y: number, w: number, title: string, sub: string, color: string, at: number) => (
    <g className="bj-pop" style={t(at)}>
      <rect x={x} y={y} width={w} height={54} rx={10} fill={`${color}14`} stroke={color} strokeWidth={1.5} />
      <text x={x + w / 2} y={y + 22} textAnchor="middle" fontSize="12" fontWeight={700} fill={SOL.base02}>{title}</text>
      <text x={x + w / 2} y={y + 39} textAnchor="middle" fontSize="9.5" fill={SOL.base01}>{sub}</text>
    </g>
  );
  const label = (x: number, y: number, text: string, color: string, at: number, anchor: "start" | "middle" | "end" = "middle") => (
    <text x={x} y={y} textAnchor={anchor} fontSize="10" fill={color} stroke={SOL.base3} strokeWidth={4} paintOrder="stroke" className="bj-fade" style={t(at)}>{text}</text>
  );
  return (
    <Stage minWidth={680}>
      <Sheet w={760} h={300} label="Hide moves a session out of the inbox while its agent keeps working, and it returns when it needs you or you write to it; Done ends the session, cancels its triggers and keeps the transcript in the archive, and it returns only when an owner writes to it or restores it">
        {(arrow) => (
          <>
            {node(300, 20, 160, "inbox", "you see it", SOL.blue, 0.1)}
            {node(90, 150, 230, "Hidden", "agent keeps working", SOL.violet, 0.5)}
            {node(440, 150, 230, "Archive", "stopped, transcript kept", SOL.base01, 0.9)}

            <Arrow head={arrow()} d="M298 60C240 66 224 100 222 144" at={0.6} />
            {label(246, 112, "Hide", SOL.base02, 0.7, "start")}
            <Arrow head={arrow()} d="M462 60C520 66 536 100 538 144" at={1.0} />
            {label(514, 112, "Done", SOL.base02, 1.1, "end")}

            <Arrow head={arrow()} d="M140 148C140 80 210 36 296 34" at={1.6} color={SOL.violet} dashed />
            <Arrow head={arrow()} d="M620 148C620 80 550 36 464 34" at={1.9} color={SOL.base1} dashed />

            {[
              { x: 205, color: SOL.violet, lines: ["back when it needs you,", "or you write to it"] },
              { x: 555, color: SOL.base01, lines: ["back when you write to it,", "or on Restore"] },
            ].map((c, i) => (
              <text key={i} x={c.x} y={226} textAnchor="middle" fontSize="10" fill={c.color} className="bj-fade" style={t(1.7 + i * 0.3)}>
                <tspan x={c.x}>{c.lines[0]}</tspan>
                <tspan x={c.x} dy={14}>{c.lines[1]}</tspan>
              </text>
            ))}
            {label(380, 284, "dashed: what brings a session back to the inbox", SOL.base1, 2.6)}
          </>
        )}
      </Sheet>
    </Stage>
  );
}
