// What an extra server is shared of this machine: the categories, and which of them a stored list turns on.
//
// The default server gets everything the daemon reports. An extra server gets its own sessions, the machine's
// identity and health, and what its stored `share` list names (store.ts StoredServer.share). The list is written
// at this machine only (`cast server share`), and read again whenever the daemon next uses it, so a category
// removed stops with the next heartbeat. What each category carries is spelled out in shareOut.ts.

export const SHARE_CATEGORIES = ["profiles", "models", "capabilities", "settings", "resources"] as const;
export type ShareCategory = (typeof SHARE_CATEGORIES)[number];

/** What a server with no `share` field is shared: the machine's resource sample, which it has been getting since extra servers existed. */
export const DEFAULT_SHARE: readonly ShareCategory[] = ["resources"];

/** `cast server share <name> none`: the word for sharing nothing. */
export const SHARE_NONE = "none";

export const isShareCategory = (name: string): name is ShareCategory => (SHARE_CATEGORIES as readonly string[]).includes(name);

/** The list a server is shared as stored: the default when it carries none. Names this build does not know are in it. */
export const storedShare = (share: readonly string[] | undefined): readonly string[] => share ?? DEFAULT_SHARE;

/** The categories a stored list turns on. A name this build does not know turns on nothing. */
export function sharedCategories(share: readonly string[] | undefined): ReadonlySet<ShareCategory> {
  return new Set(storedShare(share).filter(isShareCategory));
}
