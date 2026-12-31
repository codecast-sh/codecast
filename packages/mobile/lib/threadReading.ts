// How far a person has read an open thread on the phone: the newest reply
// counts once it is on screen in front of them. Pure, so the rule is tested
// without a screen (app/chat/thread/[id].tsx feeds it).

/** This close to the newest reply counts as at it (the web list's band). */
export const TAIL_PX = 100;

export type ThreadReadState = {
  focused: boolean;
  active: boolean;
  /** Distance from the newest reply (the list is inverted, so its offset). */
  offset: number;
  /** The thread's page is in and a linked reply, if any, has been scrolled to. */
  placed: boolean;
  /** The message a reader at the tail has read down to. */
  marker: string | undefined;
};

/** Calls `mark` when the tail comes on screen, and for each newer reply while it stays. */
export function createThreadReader(mark: (messageId: string) => void) {
  const state: ThreadReadState = { focused: false, active: false, offset: 0, placed: false, marker: undefined };
  let marked: string | undefined;
  return (patch: Partial<ThreadReadState>): void => {
    Object.assign(state, patch);
    const { focused, active, offset, placed, marker } = state;
    if (!focused || !active || !placed || offset >= TAIL_PX || !marker) {
      marked = undefined;
      return;
    }
    if (marked === marker) return;
    marked = marker;
    mark(marker);
  };
}

/** What a linked reply needs on this render. `index` is its row from the
 *  newest (-1: not held yet), `jumpedTo` the row last scrolled to. The page
 *  can land after the reply itself and move it, so the link is only `done`
 *  once the page is in; until then a jump may be made again. */
export function threadLinkStep(index: number, loading: boolean, jumpedTo: number | undefined): { jump: boolean; done: boolean } {
  return { jump: index >= 0 && index !== jumpedTo && (index > 2 || (jumpedTo ?? 0) > 2), done: !loading };
}
