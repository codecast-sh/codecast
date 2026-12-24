import rehypeHighlight from "rehype-highlight";
import { entityRemarkPlugins, plainRemarkPlugins } from "./remarkEntityIds";
import { ALONE_CARD_TYPES, remarkEntityCards, type EntityCardsOptions } from "./remarkEntityCards";
import { remarkDrafting } from "./remarkDrafting";

// ---------------------------------------------------------------------------
// Security control: neutralize invisible Unicode in rendered transcript text.
//
// Transcripts echo attacker-influenceable text verbatim (anything the agent
// read from a repo, the web, an issue, or an MCP tool). Zero-width and
// Private-Use-Area codepoints carry no visible glyph, so an attacker uses them
// to smuggle instructions a human reviewer literally cannot see (the
// invisible-Unicode / "IDEsaster" injection class). Bidirectional overrides go
// further: they reorder the *visual* run so reviewed text reads differently
// than the underlying bytes (the "trojan source" trick).
//
// Zero-width spaces (U+200B, U+200C), the BOM (U+FEFF), and every
// Private Use Area codepoint get stripped outright — they have no legitimate
// role in prose. The zero-width joiner (U+200D) stays: it is how compound
// emoji join (flags, families), and stripping it turns a Slack-mirrored
// glyph into leftover parts. Bidi controls (U+202A-U+202E, U+2066-U+2069)
// are NOT dropped (that would silently hide the tampering); each is surfaced
// as its visible codepoint so a reviewer sees that reordering was attempted.
const INVISIBLE_STRIP_RE =
  /[\u200B\u200C\uFEFF\uE000-\uF8FF]|[\u{F0000}-\u{FFFFD}]|[\u{100000}-\u{10FFFD}]/gu;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/g;

function sanitizeInvisibleUnicode(value: string): string {
  if (!value) return value;
  return value
    .replace(INVISIBLE_STRIP_RE, '')
    .replace(BIDI_CONTROL_RE, (ch) =>
      `[U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`,
    );
}

// Remark transform that cleans invisible Unicode from prose `text` nodes only.
// Fenced/inline code lives in `code`/`inlineCode` mdast nodes (a different node
// type that never reaches this walk), so verbatim code stays byte-exact —
// rewriting bytes inside a code block could corrupt legitimate source, and
// flagging there is deliberately out of scope.
export function remarkSanitizeInvisibleUnicode() {
  return (tree: any) => {
    const walk = (node: any) => {
      if (!node) return;
      if (node.type === 'text' && typeof node.value === 'string') {
        node.value = sanitizeInvisibleUnicode(node.value);
      }
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(tree);
  };
}

// Hoisted to module scope so ReactMarkdown receives stable plugin/component
// identities on every render. Inline literals here meant react-markdown re-ran
// the full parse + rehype-highlight syntax pass on EVERY parent re-render — the
// single largest hot path during a session switch (measured: ~4.2s of self time,
// 775 renders). None of these component overrides close over props, so they're
// genuinely static.
export const MD_REHYPE_PLUGINS = [rehypeHighlight];
// Runs after entity-id/mention rewriting so it cleans every prose text node,
// including those inside generated pills. Module scope keeps the identity
// stable, matching the perf note above.
// Exported so a surface that adds a plugin of its own (chat's mentions) BUILDS
// FROM this list instead of from entityRemarkPlugins — the sanitizer is a
// security control, and a surface that assembles its own list silently drops it.
// remarkDrafting turns a doc's drafting spans (alternatives, ghosts, Lab
// flags) into what a reader sees instead of literal tags.
export const MD_REMARK_PLUGINS = [remarkDrafting, ...entityRemarkPlugins, remarkSanitizeInvisibleUnicode];

/** Somebody's words quoted as a source: laid out, with every id left as they wrote it. A short id can name another
 *  session by the time it is read, and a pill would put that session's title in the author's mouth. */
export const QUOTED_MD_REMARK_PLUGINS = [...plainRemarkPlugins, remarkSanitizeInvisibleUnicode];

/** A doc's reading view (and its public share page): the same, plus a
 *  reference alone on its line drawn as its live card, as an agent's message
 *  draws it, so a doc of `mw-N` and `eg-N` lines reads as a live dashboard. */
export const DOC_MD_REMARK_PLUGINS = [...MD_REMARK_PLUGINS, [remarkEntityCards, { types: ALONE_CARD_TYPES, aloneOnly: true } satisfies EntityCardsOptions]];
