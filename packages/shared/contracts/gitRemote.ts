// One stable key for a git remote, so every spelling of one repository meets on
// the same string: `git@github.com:o/r.git`, `https://github.com/O/R/` and
// `ssh://git@github.com:22/o/r` are all `github.com/o/r`. Repo icons key on it
// today, and the project-to-repo link will.
//
// PURE isomorphic string work: the daemon, the server and both clients use it.
//
// `normalizeGitOrigin` (capabilityScopes.ts) is the older, coarser cousin that
// `git:` scope keys are already stored with. It lowercases whole paths and keeps
// an ssh port, so it can never be changed without splitting stored keys; this
// one is what a person-facing "same repo" decision uses.

/** The longest key a stored row may carry. */
export const GIT_REMOTE_KEY_MAX = 300;

const SEGMENT_SIGN_IN = /[@:]/;
// A repo name never holds a `%`. In a path it is an encoded sign-in or host (`S%40github.com`) that a key must not carry.
const SEGMENT_ENCODED = /%/;
const URL_SCHEMES = new Set(["http", "https", "ssh", "git", "git+ssh", "ssh+git"]);
// Hosts whose owner and repo names compare without case. Everywhere else the
// path keeps its case, since a self-hosted server may tell `A/b` from `a/b`.
const CASE_INSENSITIVE_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);
// GitHub's ssh-over-443 front door names the same repositories as github.com.
const HOST_ALIASES: Record<string, string> = { "ssh.github.com": "github.com", "www.github.com": "github.com" };

/** The text before its query or fragment, or null when that dropped part holds an `@`. A `?` or `#` inside a
 *  password ends the userinfo early in a naive parse (`user:pw?@host:o/r`), so the real sign-in `@` lands in the
 *  dropped part and the rest of the password would become the repo path. Nothing after the host starts may carry
 *  an `@` at all, so such text is not a remote. */
function stripQueryAndFragment(text: string): string | null {
  const at = text.search(/[?#]/);
  if (at < 0) return text;
  return text.slice(at).includes("@") ? null : text.slice(0, at);
}

/** The key of a git remote URL, or null for text that names no repository on a
 *  host (a local path, a `file://` URL, a Windows path, an empty string).
 *  Credentials, the port, a `.git` suffix, trailing slashes, a query or fragment
 *  and the case of the host (and, on GitHub, GitLab and Bitbucket, of the
 *  owner and repo) never reach the key. */
export function normalizeGitRemote(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (text.length === 0 || text.length > 2048 || /[\s\u0000-\u001f\\]/.test(text)) return null;

  let host: string;
  let path: string;
  const url = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(text);
  if (url) {
    if (!URL_SCHEMES.has(url[1].toLowerCase())) return null;
    const rest = stripQueryAndFragment(url[2]);
    if (rest === null) return null;
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const authority = rest.slice(0, slash);
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const port = /:(\d*)$/.exec(hostPort);
    if (hostPort.includes(":") && !port) return null;
    host = port ? hostPort.slice(0, port.index) : hostPort;
    path = rest.slice(slash + 1);
  } else {
    // scp-like: [userinfo@]host:path. The userinfo may hold a `:` or an `@` of its own
    // (`user:pw@host:o/r`), so the host starts after the last `@` before the first `/`.
    // A one-letter host is a Windows drive.
    const bare = stripQueryAndFragment(text);
    if (bare === null) return null;
    const firstSlash = bare.indexOf("/");
    const userinfoEnd = (firstSlash < 0 ? bare : bare.slice(0, firstSlash)).lastIndexOf("@");
    const scp = /^([^@:/]+):(.+)$/.exec(bare.slice(userinfoEnd + 1));
    if (!scp || scp[1].length < 2) return null;
    host = scp[1];
    path = scp[2];
  }

  host = host.toLowerCase().replace(/\.$/, "");
  host = HOST_ALIASES[host] ?? host;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) return null;

  const segments = path
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter((s) => s.length > 0);
  // A `@` or `:` in a path segment is a sign-in or a host that slipped past the
  // parse above (`user:pw/x@host:o/r`): such text is not a key, and never becomes one.
  // The same goes for a `%`, which can only be one of those, encoded.
  if (segments.length === 0 || segments.some((s) => s === "." || s === ".." || SEGMENT_SIGN_IN.test(s) || SEGMENT_ENCODED.test(s))) return null;
  const repoPath = segments.join("/");
  const key = `${host}/${CASE_INSENSITIVE_HOSTS.has(host) ? repoPath.toLowerCase() : repoPath}`;
  return key.length <= GIT_REMOTE_KEY_MAX ? key : null;
}

/** Whether a string is a key `normalizeGitRemote` made: what a server accepts
 *  from a client before trusting it as a row key. */
export function isGitRemoteKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length > GIT_REMOTE_KEY_MAX) return false;
  // Past the host, no segment may hold a sign-in or a port: `host/user/pw@host:o/r` is no key.
  if (key.split("/").slice(1).some((s) => SEGMENT_SIGN_IN.test(s))) return false;
  return normalizeGitRemote(`https://${key}`) === key;
}
