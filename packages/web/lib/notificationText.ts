import { entityMentionRegex } from "./entityLinks";
import { ANSI_RE, plainAgentLine, stripMachineText, stripMarkdown } from "@codecast/shared/contracts/plainText";

export { cleanNotificationBody, stripMarkdown } from "@codecast/shared/contracts/plainText";

/**
 * A session's last_message_preview is a raw transcript slice, so it can carry
 * machine framing — <task-notification>, <task-id>…</task-id>, a tag cut
 * midway by the preview length limit, ANSI color. Strip that down to whatever
 * a person would actually read; an empty result means the caller should drop
 * the preview line entirely rather than show framing debris.
 */
export function stripTranscriptTags(text: string): string {
  if (!text) return "";
  // A preview that carries machine framing is a machine message end to end —
  // a task notification, a system reminder, a teammate envelope. The tag
  // CONTENTS (tool-use ids, output-file paths) are as unreadable as the tags,
  // so there is nothing worth salvaging: drop the whole preview.
  if (/<(task-notification|system-reminder|teammate-message|session-message|task-id|tool-use|output-file|command-name)\b/i.test(text)) {
    return "";
  }
  return text
    .replace(/<\/?[a-z!][^>]*>/gi, "")
    .replace(/<\/?[a-z!][^>]*$/i, "")
    .replace(ANSI_RE, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const FRONTMATTER_RE = /^---\n[\s\S]*?\n---\n?/;
const LEADING_H1_RE = /^#\s+.+\n+/;

/**
 * A doc body for rendering under a header that already shows the doc's title:
 * frontmatter and the leading H1 drop (both would duplicate the chrome), the
 * markdown itself stays intact. Used by the expanded doc card.
 */
export function docBodyMarkdown(content: string | undefined | null): string {
  if (!content) return "";
  return content.replace(FRONTMATTER_RE, "").replace(LEADING_H1_RE, "");
}
// Shared mention shape: strips `@[Title id]` down to its display text.
const ENTITY_MENTION_RE = entityMentionRegex();

/** A comment's markdown as plain words for a one-line label: an @[Title id] mention as its title, an image as the word, markup gone. */
export function plainCommentText(content: string): string {
  return plainAgentLine(content.replace(/!\[[^\]]*\]\([^)]*\)/g, " image ").replace(ENTITY_MENTION_RE, "$1"));
}

/**
 * Multi-line plain-text peek at a doc body for hover cards: drops frontmatter,
 * code fences, and the leading H1 (it duplicates the card title), resolves
 * @[Title id] entity mentions to their display text, and keeps paragraph
 * breaks — unlike notification strings, which flatten to one line.
 */
export function docContentPreview(content: string | undefined | null, maxLen = 700): string {
  if (!content) return "";
  const body = content
    .replace(FRONTMATTER_RE, "")
    .replace(LEADING_H1_RE, "");
  const cleaned = stripMarkdown(stripMachineText(body).replace(ENTITY_MENTION_RE, "$1"), { keepNewlines: true });
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trimEnd() + "…";
}
