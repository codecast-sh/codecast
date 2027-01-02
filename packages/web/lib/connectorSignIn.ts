// A connector's return that reached a browser nobody is signed in to: a
// connect started in the desktop app or the CLI opens in the system browser.
// The return is kept in this tab while the person signs in, and the
// integrations page finishes it afterwards.
import { parseConnectorReturn } from "./connectorReturn";
import { browserStorage, returnStash, type ReturnStorage } from "./returnStash";
import { settingsPathFor } from "./settingsSections";

export type ReturnAddress = { search: string; hash: string };

export const CONNECTOR_SIGN_IN_URL = `/login?reason=connector&return_to=${encodeURIComponent(settingsPathFor("integrations"))}`;

const stash = returnStash("codecast-connector-return", "app");
// The address tail is what this return is made of; it travels as the stash's code.
const asStashed = (from: ReturnAddress) => ({ code: `${from.search}${from.hash}`, state: null, error: null });

/** Keep a return waiting for its person. False when there is nothing to finish, or this tab cannot keep it. */
export function keepForSignIn(from: ReturnAddress, store: ReturnStorage | null = browserStorage()): boolean {
  if (parseConnectorReturn(from.hash, from.search)?.kind !== "confirm") return false;
  stash.put(asStashed(from), store);
  return stash.canResume(asStashed(from), store);
}

/** The return kept before a sign-in, once. */
export function takeAfterSignIn(store: ReturnStorage | null = browserStorage()): ReturnAddress | null {
  const kept = stash.read("", store);
  if (!kept) return null;
  stash.clear(kept, store);
  const address = kept.code ?? "";
  const at = address.indexOf("#");
  return at === -1 ? null : { search: address.slice(0, at), hash: address.slice(at) };
}
