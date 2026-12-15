// How the phone's call stage lays out the people in it. No React Native here,
// so the decisions are testable (lib/calls/stageLayout.test.ts).
//
// The tiles share the stage's whole box: a face is cropped to fill its tile
// (objectFit cover), so a tile may take any shape between a tall portrait and
// a wide landscape, and the layout that gives each tile the most room wins.

export type Box = { width: number; height: number };
export type TileSize = { width: number; height: number };
export type GridLayout = { cols: number; rows: number; tile: TileSize };

export const STAGE_GAP = 8;

/** Narrowest and widest a tile may be (width / height): past these a face
 *  crops to a sliver. */
const MIN_ASPECT = 0.56;
const MAX_ASPECT = 1.9;

/** The column count that gives each of `count` tiles the most area in `box`,
 *  each tile's shape clamped between MIN_ASPECT and MAX_ASPECT. */
export function stageGrid(count: number, box: Box, gap = STAGE_GAP): GridLayout {
  const n = Math.max(1, count);
  let best: GridLayout = { cols: 1, rows: n, tile: { width: 0, height: 0 } };
  let bestArea = -1;
  for (let cols = 1; cols <= Math.min(n, 3); cols++) {
    const rows = Math.ceil(n / cols);
    const cellW = (box.width - gap * (cols - 1)) / cols;
    const cellH = (box.height - gap * (rows - 1)) / rows;
    if (cellW <= 0 || cellH <= 0) continue;
    let w = cellW;
    let h = cellH;
    if (w / h > MAX_ASPECT) w = h * MAX_ASPECT;
    if (w / h < MIN_ASPECT) h = w / MIN_ASPECT;
    const area = w * h;
    if (area > bestArea + 0.5) {
      bestArea = area;
      best = { cols, rows, tile: { width: Math.floor(w), height: Math.floor(h) } };
    }
  }
  return best;
}

export type StageMode =
  | { kind: 'alone' }
  | { kind: 'grid' }
  | { kind: 'focus'; id: string; screen: boolean };

/** What owns the stage: a face somebody tapped to focus, else a shared
 *  screen, else everybody in a grid. Alone in the call, your own tile fills
 *  it. A focus on somebody who has left falls back. */
export function stageMode(opts: { focusId: string | null; screenId: string | null; remoteIds: string[] }): StageMode {
  const { focusId, screenId, remoteIds } = opts;
  if (focusId && (remoteIds.includes(focusId) || focusId === screenId)) return { kind: 'focus', id: focusId, screen: focusId === screenId };
  if (screenId) return { kind: 'focus', id: screenId, screen: true };
  if (remoteIds.length === 0) return { kind: 'alone' };
  return { kind: 'grid' };
}
