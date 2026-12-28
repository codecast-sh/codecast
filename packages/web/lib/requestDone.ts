// Every Done press (a card's X, a chord, a menu, the priorities list) asks here,
// and the one mounted SessionDoneHost (components/inbox/SessionActions) reviews
// it and ends the sessions. The review outlives the card or menu that asked.

const listeners = new Set<(ids: string[]) => void>();

export function subscribeDone(listener: (ids: string[]) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestDone(ids: string[]) {
  if (ids.length) for (const listener of listeners) listener(ids);
}
