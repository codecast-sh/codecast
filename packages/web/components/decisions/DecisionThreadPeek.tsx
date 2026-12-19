"use client";
// A decision card draws no thread: the person talks to the session in its own
// composer (DecisionDiscussion links to it from every other surface). The
// docked card still passes this as its `thread` slot; drop the slot from
// SessionDecisionCard and delete this file once that file's open edit lands.
export function DecisionThreadPeek(_: { decisionId: string; onOpen: () => void }) {
  return null;
}
