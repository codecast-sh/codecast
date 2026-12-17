// Settings modal sections and their mapping from the legacy /settings/* URLs.
//
// Settings render in a modal (components/settings/SettingsModal.tsx), not as
// pages. The old routes stay alive for hard loads (bookmarks, OAuth returns,
// plain <a href> links): SettingsLayout maps the URL through
// `settingsSectionForPath` and bounces home with the modal open, and the
// router compat shim (src/compat) intercepts in-app push/Link navigations to
// these paths so the modal opens in place with no route change at all.
//
// Pure module — no React. Imported by the store, the router compat layer, and
// the modal component; keep it dependency-free.

export type SettingsSectionId =
  | "general"
  | "accounts"
  | "plan"
  | "notifications"
  | "sounds"
  | "keyboard"
  | "editor"
  | "calls"
  | "voice"
  | "team"
  | "managed-devices"
  | "access-log"
  | "vault-groups"
  | "sync"
  | "privacy"
  | "integrations"
  | "phone"
  | "agents"
  | "agent-library"
  | "harness"
  | "approvals"
  | "daemon"
  | "provider-keys"
  | "claude-accounts"
  | "account-pool"
  | "cli"
  | "devices"
  | "migrate"
  | "desktop"
  | "apps"
  | "installed-apps"
  | "mcp-servers"
  | "connected-agents";

export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "general";

const PATH_TO_SECTION: Record<string, SettingsSectionId> = {
  "/settings": DEFAULT_SETTINGS_SECTION,
  "/settings/profile": "general",
  "/settings/accounts": "accounts",
  "/settings/plan": "plan",
  "/settings/notifications": "notifications",
  "/settings/sounds": "sounds",
  "/settings/keyboard": "keyboard",
  "/settings/editor": "editor",
  "/settings/calls": "calls",
  "/settings/voice": "voice",
  "/settings/team": "team",
  "/settings/vault-groups": "vault-groups",
  "/settings/managed-devices": "managed-devices",
  "/settings/access-log": "access-log",
  "/settings/sync": "sync",
  "/settings/privacy": "privacy",
  "/settings/integrations": "integrations",
  "/settings/phone": "phone",
  "/settings/integrations/github-app": "integrations",
  "/settings/agents": "agents",
  "/settings/agent-library": "agent-library",
  "/settings/harness": "harness",
  "/settings/approvals": "approvals",
  "/settings/daemon": "daemon",
  "/settings/provider-keys": "provider-keys",
  "/settings/claude-accounts": "claude-accounts",
  "/settings/account-pool": "account-pool",
  "/settings/cli": "cli",
  "/settings/devices": "devices",
  "/settings/migrate": "migrate",
  "/settings/desktop": "desktop",
  "/settings/apps": "apps",
  "/settings/installed-apps": "installed-apps",
  "/settings/mcp-servers": "mcp-servers",
  "/settings/connected-agents": "connected-agents",
};

/**
 * Settings sections that grew into pages of their own. Their old URLs (and the
 * settings nav entry) lead to the page.
 */
export const SETTINGS_PAGES_MOVED: Record<string, string> = {
  "/settings/agent-features": "/agent-features",
};

/** The address that opens a section: its own /settings/<id> URL. A hard load
 *  or an in-app push to it opens the modal on that section. */
export function settingsPathFor(section: SettingsSectionId): string {
  return Object.keys(PATH_TO_SECTION).find((path) => PATH_TO_SECTION[path] === section && path !== "/settings") ?? "/settings";
}

export interface SettingsPathHit {
  section: SettingsSectionId;
  /** Query string (no leading "?") carried by the settings URL, e.g. the
   * GitHub OAuth error return or the team-setup handoff. Empty when none. */
  search: string;
}

/**
 * Map a /settings/* URL (path with optional query/hash) to its modal section.
 * Returns null for non-settings paths AND for the flow pages that remain real
 * routes (/settings/team/create, /settings/team/join,
 * /settings/accounts/link-github).
 */
export function settingsSectionForPath(path: string): SettingsPathHit | null {
  const qIndex = path.indexOf("?");
  const search = qIndex === -1 ? "" : path.slice(qIndex + 1).split("#")[0];
  const clean = (qIndex === -1 ? path : path.slice(0, qIndex)).split("#")[0].replace(/\/+$/, "") || "/";
  const section = PATH_TO_SECTION[clean];
  return section ? { section, search } : null;
}

/**
 * The fragment an in-app settings link carried (`#source-src-4`): the modal
 * opens in place without changing the URL, so the panel that owns the anchor
 * reads it here once, as a hard load reads it from the location.
 */
let pendingAnchor: string | null = null;

export function rememberSettingsAnchor(path: string): void {
  const at = path.indexOf("#");
  pendingAnchor = at === -1 ? null : path.slice(at);
}

export function peekSettingsAnchor(): string | null {
  return pendingAnchor;
}

/** The panel that used the anchor clears it, so a later open of the same section starts at its top. */
export function clearSettingsAnchor(): void {
  pendingAnchor = null;
}
