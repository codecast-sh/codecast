// The server this `cast` process selected, readable by code that must stay
// leaf-small (a git credential helper, the config readers' neighbours).
//
// select.ts sets it, and only the CLI entry selects: in the daemon it stays
// null, which reads as the default server. It imports nothing, so a module on
// the daemon's static graph can ask "which server is this process?" without
// pulling the selection code in with it.

export type ActiveServer = { name: string; url: string; token: string };

export const activeServer: { current: ActiveServer | null } = { current: null };

/**
 * Where a daemon call about one conversation goes when the conversation syncs
 * to an extra server: its address and token, or undefined for the default's.
 * Set by the daemon's router (boot.ts) and null everywhere else, so a Convex
 * client built from config.json can ask without loading the router.
 */
export const conversationTargets: { of: ((conversationId: string) => { convexUrl: string; token: string } | undefined) | null } = { of: null };
