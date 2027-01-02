// What the task screen says about a Jira issue under a security level
// (docs/architecture/issue-sync.md S15): a quiet mark beside the title that edits
// stay in Codecast, and one on each comment that was written where it could not
// go. Each is an icon with its words behind a press, and the same words for a
// screen reader. Same words as web's marks (web lib/integrations RESTRICTED_LINE,
// commentNotSentLine, commentNotSentWhy). Pure, so it runs under bun test without
// react-native.

type External = { provider?: string; restricted?: boolean; not_sent?: boolean; not_sent_why?: string } | null | undefined;
export type QuietMarkWords = { words: string; why?: string };

const NAMES: Record<string, string> = { linear: 'Linear', github: 'GitHub', kaneo: 'Kaneo', jira: 'Jira' };

/** The mark of a restricted task: edits stay here. */
export function restrictedMark(external: External): QuietMarkWords | null {
  return external?.restricted ? { words: 'Edits stay in Codecast', why: 'Restricted in Jira' } : null;
}

/** The mark on a comment that was written where it could not go, with the reason the server stored (none for a comment kept before it stored one). */
export function commentNotSentMark(external: External): QuietMarkWords | null {
  if (!external?.not_sent) return null;
  const name = NAMES[external.provider ?? ''] ?? 'the tracker';
  const why = {
    restricted: `The issue was restricted in ${name}`,
    elsewhere: `This task is filed outside the workspace of its ${name} project`,
    unsynced: `This project no longer syncs with ${name}`,
    failed: `${name} did not accept it`,
  }[external.not_sent_why ?? ''];
  return { words: `Not sent to ${name}`, ...(why ? { why } : {}) };
}

/** What a screen reader says of a mark. */
export const markLabel = (mark: QuietMarkWords): string => (mark.why ? `${mark.words}. ${mark.why}` : mark.words);
