// "Only my top priorities": which sessions may interrupt a person. Each
// workspace they work in has its own line: All (the default: every session
// rings) or a top N. Under a top N, a session waiting on them, asking
// permission, failing or asking a decision rings only when it serves one of
// their N highest-ranked priorities there; the rest are held: the bell row is
// written quiet (in the list, no push, no banner, no text), so nothing is
// lost, only not interrupting.
//
// Stored on the users row (users.priority_focus) as the workspaces that have
// a top N; a workspace not listed is All. Read by the server's gates (convex
// lib/priorityFocus) and the web chime (web store/priorityFocus), drawn in
// Settings › Notifications › Sessions and by `cast notify focus`.

export type PriorityFocus = Array<{ workspace: string; top: number }>;

/** The choices each workspace's line offers besides All. */
export const PRIORITY_FOCUS_TOPS = [1, 2, 3, 5, 10] as const;
export const PRIORITY_FOCUS_TOP_MAX = 10;

/** The lines as stored; anything else (a cache from before lines were per workspace) reads as none. */
export function focusLines(f: unknown): PriorityFocus {
  return Array.isArray(f) ? f : [];
}

/** The workspace's top N, or null for All. */
export function focusTopFor(f: unknown, workspace: string): number | null {
  return focusLines(f).find((w) => w.workspace === workspace)?.top ?? null;
}

/** Set one workspace's line: a top N, or null for All. */
export function setFocusTop(f: unknown, workspace: string, top: number | null): PriorityFocus {
  const rest = focusLines(f).filter((w) => w.workspace !== workspace);
  return top == null ? rest : [...rest, { workspace, top: clampFocusTop(top) }];
}

/**
 * Whether a session rings under its workspace's line: always under All (null);
 * under a top N only when it serves one of the person's own priorities ranked
 * N or higher (`rank` null: no priority of theirs, or one no longer active).
 */
export function focusRings(top: number | null, rank: number | null): boolean {
  return top == null || (rank != null && rank <= top);
}

/** Clamp a typed N into what the setting holds. */
export function clampFocusTop(n: number): number {
  if (!Number.isFinite(n)) return PRIORITY_FOCUS_TOPS[0];
  return Math.max(1, Math.min(PRIORITY_FOCUS_TOP_MAX, Math.round(n)));
}

/** How a line reads: "All" or "Top 3". */
export function focusTopLabel(top: number | null): string {
  return top == null ? "All" : `Top ${top}`;
}
