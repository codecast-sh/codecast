import { describe, expect, test } from "bun:test";
import { watchTelemetryOptOut } from "../telemetryOptOutWatch";

// The viewer's opt-out as the store holds it: reported once the user row is known and when
// it changes, never while signed out or loading (the local copy stands then).
type User = { telemetry_opt_out?: boolean } | null | undefined;
let state = { currentUser: undefined as User };
const listeners = new Set<(s: typeof state, prev: typeof state) => void>();
function setUser(currentUser: User) {
  const prev = state;
  state = { currentUser };
  for (const l of [...listeners]) l(state, prev);
}
// A stand-in store handed to the watcher, so the real store module is never substituted.
const store = {
  getState: () => state,
  subscribe: (l: (s: typeof state, prev: typeof state) => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

describe("watchTelemetryOptOut", () => {
  test("says nothing while the user is unknown or signed out", () => {
    state = { currentUser: undefined };
    const seen: boolean[] = [];
    const stop = watchTelemetryOptOut((on) => seen.push(on), store);
    setUser(null);
    expect(seen).toEqual([]);
    stop();
  });

  test("reports the flag when the row arrives and on each change, once per value", () => {
    state = { currentUser: undefined };
    const seen: boolean[] = [];
    const stop = watchTelemetryOptOut((on) => seen.push(on), store);
    setUser({});
    setUser({ telemetry_opt_out: undefined });
    setUser({ telemetry_opt_out: true });
    setUser({ telemetry_opt_out: true });
    setUser(null);
    setUser({ telemetry_opt_out: undefined });
    expect(seen).toEqual([false, true, false]);
    stop();
  });

  test("reads a row that is already there", () => {
    state = { currentUser: { telemetry_opt_out: true } };
    const seen: boolean[] = [];
    watchTelemetryOptOut((on) => seen.push(on), store)();
    expect(seen).toEqual([true]);
  });
});
