// The outside pages a short text names, so a Vault request's why ("expo.dev >
// Settings > Access tokens", "https://dash.cloudflare.com/...") opens where the
// key lives in one press. Plain text otherwise: no markdown, no mentions.

/** Top-level domains a bare host is taken as a link with; a word like `secrets.ts` or `v1.2` is not one. */
const LINK_TLDS = "com|dev|io|ai|app|co|net|org|sh|so|xyz|cloud|tech|us|me|gg|fm|tv|run|site|page|work|team";
const LINK_RE = new RegExp(String.raw`\b(?:https?:\/\/[^\s<>()]+|(?:[a-z0-9-]+\.)+(?:${LINK_TLDS})\b(?:\/[^\s<>()]*)?)`, "gi");
/** Top-level domains that are also script extensions: `deploy.sh` is a file, so a bare host on one links only with a path (`codecast.sh/install`). */
const FILE_TLD = /\.sh$/i;
/** Punctuation a sentence puts after a link, never part of it. */
const TRAILING = /[.,;:!?'"\]]+$/;

export type TextPart = { text: string; href?: string };

export function splitLinks(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let at = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const raw = m[0].replace(TRAILING, "");
    const start = m.index!;
    // An address's @domain is the person's, not a page.
    if (start > 0 && text[start - 1] === "@") continue;
    if (!/^https?:\/\//i.test(raw) && !raw.includes("/") && FILE_TLD.test(raw)) continue;
    if (start > at) parts.push({ text: text.slice(at, start) });
    parts.push({ text: raw, href: /^https?:\/\//i.test(raw) ? raw : `https://${raw}` });
    at = start + raw.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}
