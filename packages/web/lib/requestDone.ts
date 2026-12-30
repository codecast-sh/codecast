// Every Done press (a card's X, a chord, a menu, the priorities list) asks here,
// and the one mounted SessionDoneHost (components/inbox/SessionActions) reviews
// it and ends the sessions. The review outlives the card or menu that asked.

/** `ask`: the surface lists sessions the inbox may not hold, so what stopping them loses is read from the server first. */
export type DoneOptions = { ask?: boolean };

const listeners = new Set<(ids: string[], opts: DoneOptions) => void>();

export function subscribeDone(listener: (ids: string[], opts: DoneOptions) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestDone(ids: string[], opts: DoneOptions = {}) {
  if (ids.length) for (const listener of listeners) listener(ids, opts);
}
