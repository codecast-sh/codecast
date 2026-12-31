// The tags an agent reads as saying who is speaking, and the one place they are
// taken out of text somebody else wrote. A leaf: every writer of a frame
// imports it, and it imports nothing.
//
// A frame ends at its closing tag, so a body that carried one could end its own
// wrapper and go on as a trigger, a reminder or another person. Every writer
// passes what it did not write itself through neutralizeFrameTags, which turns
// the "<" into "&lt;" (a markdown reader shows "<" anyway), and every parser
// turns it back with restoreFrameTags, so the words read the same everywhere
// and only the real wrapper carries the tag. frameTags.test.ts holds each
// writer to it.

/** The wire tags a delivered turn opens with. */
export const WIRE_TAGS = [
  "session-message", "agent-message", "user-message", "task-comment", "decision-discussion", "line-chat", "teammate-message", "scheduled-task",
  "session-escalation",
] as const;

/** What codecast writes around or inside a turn besides those. */
const CODECAST_TAGS = [
  "proposal-message", "chat-mention", "codecast-goal", "goal-objective", "line-chat-brief", "org-context", "thread-state", "history-priorities",
  "priorities", "worker-report", "waiting-session", "area-change", "role-card", "role-wake", "mention-context", "cast-decision", "cast-vault-ready",
] as const;

/** What the agents' own harnesses write into a turn, and a model takes as theirs. */
const HARNESS_TAGS = [
  "system-reminder", "task-reminder", "task-notification", "pasted_content", "command-name", "command-message", "command-args",
  "local-command-stdout", "local-command-stderr", "local-command-caveat", "bash-input", "bash-stdout", "bash-stderr", "user-prompt-submit-hook",
  "system_notification", "environment_context", "user_instructions", "turn_aborted", "codex_internal_context",
] as const;

const FRAME_TAGS: ReadonlySet<string> = new Set([...WIRE_TAGS, ...CODECAST_TAGS, ...HARNESS_TAGS]);
// Tags that carry a nonce (fence.ts, projectContext.ts). A look-alike with another nonce closes nothing, but it reads as if it did.
const NONCED = /^(untrusted|project-context|instructions)-[0-9a-f]{4,}$/;

/** Tags a caller may leave live: "untrusted" for the fences codecast put in a body it built, "mention-context" for a composer's own. */
export type KeptTag = "untrusted" | (typeof CODECAST_TAGS)[number] | (typeof HARNESS_TAGS)[number];

/** What a person's own composer may send live: the context of what they mentioned, and tags that name nobody else as the speaker. */
export const COMPOSER_KEEPS: readonly KeptTag[] = ["untrusted", "mention-context", "cast-decision", "cast-vault-ready", ...HARNESS_TAGS.filter((t) => t !== "system-reminder" && t !== "task-reminder")];

// A tag's opening, with the spaces and invisible characters a model reads past.
const OPENING = /<([\s\p{Cf}]{0,8}\/?[\s\p{Cf}]{0,8})([a-z][\w\p{Cf}-]*)/giu;
const NEUTRALIZED = /&lt;([\s\p{Cf}]{0,8}\/?[\s\p{Cf}]{0,8})([a-z][\w\p{Cf}-]*)/giu;

function frameTagOf(name: string): string | null {
  const plain = name.replace(/\p{Cf}/gu, "").toLowerCase();
  return FRAME_TAGS.has(plain) ? plain : NONCED.exec(plain)?.[1] ?? null;
}

/** A foreign body made safe to place inside a frame: it can no longer open or close one. */
export function neutralizeFrameTags(body: string, keep: readonly KeptTag[] = []): string {
  if (!body.includes("<")) return body;
  return body.replace(OPENING, (all, lead: string, name: string) => {
    const tag = frameTagOf(name);
    return tag && !(keep as readonly string[]).includes(tag) ? `&lt;${lead}${name}` : all;
  });
}

/** The body as its author wrote it, for display. */
export function restoreFrameTags(body: string): string {
  if (!body.includes("&lt;")) return body;
  return body.replace(NEUTRALIZED, (all, lead: string, name: string) => (frameTagOf(name) ? `<${lead}${name}` : all));
}

/** A name as an attribute value of a frame: no quote, line break or frame tag that would end it early. */
export const cleanFrameLabel = (name: string): string => neutralizeFrameTags(name.replace(/"/g, "'").replace(/[\r\n]+/g, " "));

/** cleanFrameLabel for a frame whose reader ends the opening tag at the first ">". */
export const plainFrameLabel = (name: string): string => cleanFrameLabel(name.replace(/>/g, "›").replace(/\s*[\r\n]+\s*/g, " "));

/** Whether a turn opens with a frame, rather than with words. */
export const opensFrame = (content: string): boolean => {
  const open = /^\s*<([a-z][\w-]*)[\s>]/i.exec(content);
  return !!open && frameTagOf(open[1]) !== null;
};
