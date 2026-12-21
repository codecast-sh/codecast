// The viewer's telemetry opt-out as the client sees it: users.telemetry_opt_out
// on the signed-in user row. A leaf over the store, relative imports only, so
// the phone's analytics can import it too (as it does regulatedData).
import { useInboxStore } from "../store/inboxStore";

type UserRow = { telemetry_opt_out?: boolean } | null | undefined;
type UserStore = {
  getState: () => { currentUser?: unknown };
  subscribe: (listener: (s: { currentUser?: unknown }, prev: { currentUser?: unknown }) => void) => () => void;
};

/**
 * Calls `onChange` with the flag when the signed-in user row is known and
 * whenever it changes. A signed-out or still-loading viewer decides nothing, so
 * the local copy stands.
 */
export function watchTelemetryOptOut(onChange: (on: boolean) => void, store: UserStore = useInboxStore): () => void {
  let last: boolean | null = null;
  const check = (user: UserRow) => {
    if (!user) return;
    const on = user.telemetry_opt_out === true;
    if (on === last) return;
    last = on;
    onChange(on);
  };
  check(store.getState().currentUser as UserRow);
  return store.subscribe((s, prev) => {
    if (s.currentUser !== prev.currentUser) check(s.currentUser as UserRow);
  });
}
