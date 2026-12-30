// The answers older than the live week that this window holds. The live team
// feed answers for every answer of its workspace once it is past the week,
// save two kinds, each answered for by the read that covers it
// (hooks/useAnsweredHistory):
// - those this window read back, by an older page or a search hit;
// - those answered since the edge the Answered view's walk started from. The
//   walk reads only what came before that edge, and the live week's edge
//   moves on while the page stays open, so an answer that ages out of the week
//   after the walk started stays until a reload.
// A live push that stopped at its cap leaves the rest of the week to the same
// reads, by the same two rules (answeredReads, liveReach).
// What is held belongs to the signed-in account and its epoch: another account's
// holds count for nothing. A reload holds none, so the first push of the live feed drops what the last
// visit read and the store keeps only the week until the reader reads back again.
import { accountEpochOf } from "../../hooks/useBootstrapCollection";
import { useInboxStore } from "../../store/inboxStore";

const held = new Set<string>();
const walkEdges = new Map<string, number>();
let heldFor = "";

/** Let go of what another account, or this one before a resync, held. */
const forThisAccount = (): void => {
  const account = accountEpochOf(useInboxStore.getState());
  if (account === heldFor) return;
  _releaseOlderAnswers();
  heldFor = account;
};

export const holdOlderAnswers = (ids: Iterable<string>): void => { forThisAccount(); for (const id of ids) held.add(id); };

/** The walk of `workspace` starts at `before`: answers from there on stay. A later walk starts later; the earliest edge holds. */
export const holdAnswersSince = (workspace: string, before: number): void => {
  forThisAccount();
  walkEdges.set(workspace, Math.min(walkEdges.get(workspace) ?? Infinity, before));
};

/** Whether this window holds an answer of `workspace` answered at `at`. */
export const olderAnswerHeld = (id: string, workspace: string, at: number): boolean => {
  forThisAccount();
  return held.has(id) || at >= (walkEdges.get(workspace) ?? Infinity);
};

/** Hold nothing. Tests call it for a reload. */
export const _releaseOlderAnswers = (): void => { held.clear(); walkEdges.clear(); };
