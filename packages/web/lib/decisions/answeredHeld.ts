// The answers older than the live week that this window holds. The live team
// feed answers for every answer of its workspace once it is past the week,
// save two kinds, each answered for by the read that covers it
// (hooks/useAnsweredHistory):
// - those this window read back, by an older page or a search hit;
// - those answered since the edge the Answered view's walk started from. The
//   walk reads only what came before that edge, and the live week's edge
//   moves on while the page stays open, so an answer that ages out of the week
//   after the walk started stays until a reload.
// A reload holds none, so the first push of the live feed drops what the last
// visit read and the store keeps only the week until the reader reads back again.
const held = new Set<string>();
const walkEdges = new Map<string, number>();

export const holdOlderAnswers = (ids: Iterable<string>): void => { for (const id of ids) held.add(id); };

/** The walk of `workspace` starts at `before`: answers from there on stay. A later walk starts later; the earliest edge holds. */
export const holdAnswersSince = (workspace: string, before: number): void => {
  walkEdges.set(workspace, Math.min(walkEdges.get(workspace) ?? Infinity, before));
};

/** Whether this window holds an answer of `workspace` answered at `at`. */
export const olderAnswerHeld = (id: string, workspace: string, at: number): boolean => held.has(id) || at >= (walkEdges.get(workspace) ?? Infinity);

/** Tests only. */
export const _releaseOlderAnswers = (): void => { held.clear(); walkEdges.clear(); };
