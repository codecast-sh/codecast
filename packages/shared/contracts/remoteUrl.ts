// A checkout's git remote as codecast stores and shows it. `git remote get-url
// origin` returns the URL exactly as the clone was made, userinfo included
// (https://user:pass@host/o/r). What codecast keeps about a session is read by
// everyone it is shared with, and the userinfo belongs to one person's machine,
// so an address loses it before it is sent, stored or returned. Pure; loads in
// the CLI, the Convex runtime and the browser.

const SCHEME_AUTHORITY = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i;
const SSH_SCHEMES = new Set(["ssh", "git+ssh", "ssh+git"]);

/**
 * The remote without userinfo. An http(s) or other URL loses all of it, a
 * lone user included. An ssh:// URL keeps its user, which names the account to
 * sign in as (ssh://git@host/o/r), and loses what follows a colon. An scp-style address (git@host:o/r) and a local path have no
 * userinfo to lose and come back unchanged. The same string when nothing changed.
 */
export function normalizeRemoteAddress<T extends string | null | undefined>(url: T): T {
  if (!url) return url;
  const m = SCHEME_AUTHORITY.exec(url);
  if (!m) return url;
  const [whole, scheme, authority] = m;
  // The userinfo may hold an unescaped "@"; the host follows the last one.
  const at = authority.lastIndexOf("@");
  if (at < 0) return url;
  const userinfo = authority.slice(0, at);
  const host = authority.slice(at + 1);
  const keep = SSH_SCHEMES.has(scheme.toLowerCase()) ? userinfo.split(":")[0] : "";
  if (keep === userinfo) return url;
  return `${scheme}://${keep ? `${keep}@` : ""}${host}${url.slice(whole.length)}` as T;
}

/** Field names that hold a checkout's remote address in codecast's payloads and rows. */
export const REMOTE_ADDRESS_FIELDS = ["git_remote_url", "remote_url", "from_git_remote_url", "to_git_remote_url"] as const;

/**
 * The object with every remote-address field (top level, and inside a nested
 * `folder_move`) normalized. The same reference when nothing
 * changed, so a caller can tell a no-op cheaply.
 */
export function withNormalizedRemotes<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of REMOTE_ADDRESS_FIELDS) {
    const v = record[key];
    if (typeof v !== "string") continue;
    const clean = normalizeRemoteAddress(v);
    if (clean !== v) (out ??= { ...record })[key] = clean;
  }
  const move = record.folder_move;
  if (move && typeof move === "object" && !Array.isArray(move)) {
    const cleanMove = withNormalizedRemotes(move);
    if (cleanMove !== move) (out ??= { ...record }).folder_move = cleanMove;
  }
  return (out ?? value) as T;
}
