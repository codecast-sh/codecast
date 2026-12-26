import type { ComponentType, CSSProperties } from "react";
import { trackerMarkShape } from "@codecast/shared/render/trackerMarks";

type Glyph = ComponentType<{ className?: string; style?: CSSProperties }>;

const made = new Map<string, Glyph>();

/**
 * A tracker's own logo as an icon component, the shape a lucide icon has: it
 * takes a class and a style and inks itself in `currentColor`, so APP_LOOK
 * hands it to every surface that draws an app's icon (the integrations page,
 * the task rows, an issue named in a message). The paths are the shared
 * module's, the same ones the phone draws.
 */
export function trackerGlyph(id: "github" | "linear" | "kaneo" | "jira" | "basecamp"): Glyph {
  let glyph = made.get(id);
  if (!glyph) {
    const shape = trackerMarkShape(id)!;
    glyph = function TrackerGlyph({ className, style }) {
      return (
        <svg viewBox={shape.viewBox} fill="currentColor" fillRule={shape.evenOdd ? "evenodd" : undefined} className={className} style={style} aria-hidden="true" focusable="false" data-glyph={id}>
          {shape.paths.map((d) => (
            <path key={d} d={d} />
          ))}
        </svg>
      );
    };
    made.set(id, glyph);
  }
  return glyph;
}
