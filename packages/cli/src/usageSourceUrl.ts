// Which URLs a usage source may name (usageSources.ts). The daemon sends the
// source's key to this URL, so the rule is about where a key may go:
//
// - https, any host. TLS authenticates the host the person typed, and the key
//   goes only there.
// - http only for a LITERAL loopback host: `localhost`, 127.x.x.x or `[::1]`,
//   for an adapter on the same machine. A name never earns loopback by what it
//   resolves to: `http://localtest.me` (which resolves to 127.0.0.1 today) is
//   refused, because DNS can answer differently on the next poll and the key
//   would leave the machine in the clear. `*.localhost` is refused for the
//   same reason (only the exact name is treated as loopback). An https name
//   that resolves to loopback is fine: the certificate still names the host.
// - no credentials in the URL, no query and no fragment: the key travels in
//   the Authorization header, and a URL is printed by `cast usage source ls`.
//
// Every refusal is a fixed phrase. None repeats the URL, which may carry what
// the person pasted by mistake.

export const MAX_SOURCE_URL_LENGTH = 2048;

export type SourceUrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** `localhost`, an IPv4 address in 127.0.0.0/8 or `[::1]`, as the URL parser spells a hostname (numeric forms like `127.1` arrive as 127.0.0.1). */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

export function checkUsageSourceUrl(raw: unknown): SourceUrlCheck {
  if (typeof raw !== "string" || !raw || raw.length > MAX_SOURCE_URL_LENGTH || raw !== raw.trim() || /[\x00-\x20\x7f]/.test(raw)) {
    return { ok: false, reason: "not a valid URL" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  // An "@" before the first path, query or fragment mark is a userinfo part, even an empty one.
  const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
  if (url.username || url.password || authority.includes("@")) {
    return { ok: false, reason: "the URL carries credentials: pass the key with --key or --key-file, not in the URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "only https URLs are allowed (http only for localhost)" };
  if (!url.hostname) return { ok: false, reason: "not a valid URL" };
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    return { ok: false, reason: "http is only allowed for localhost, 127.x.x.x and [::1]: use https for any other host" };
  }
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    return { ok: false, reason: "the URL must not carry a query or a fragment: the key goes in the Authorization header" };
  }
  return { ok: true, url };
}
