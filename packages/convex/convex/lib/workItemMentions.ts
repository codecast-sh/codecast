// The short ids of tasks (`ct-`) and plans (`pl-`) a person's words name. addMessage appends the session to any task or
// plan a user message names, and the delete's last check reads the session's own words for the same ids, so both use one
// pattern. A leaf: no imports.
export const PLAN_MENTION = /\bpl-[a-z0-9]{3,8}\b/gi;
export const TASK_MENTION = /\bct-[a-z0-9]{3,8}\b/gi;

/** The distinct ids `re` finds in `content`, lowercased. */
export function mentionsOf(content: string, re: RegExp): string[] {
  return [...new Set((content.match(re) ?? []).map((m) => m.toLowerCase()))];
}
