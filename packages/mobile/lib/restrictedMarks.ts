// What the task screen says about a Jira issue under a security level
// (docs/architecture/issue-sync.md S14). Same words as web's task header and
// comment stream (web lib/integrations RESTRICTED_LINE, commentNotSentLine).
// Pure, so it runs under bun test without react-native.

type External = { provider?: string; restricted?: boolean; not_sent?: boolean } | null | undefined;

const NAMES: Record<string, string> = { linear: 'Linear', github: 'GitHub', kaneo: 'Kaneo', jira: 'Jira' };

/** The line under a restricted task's title: edits stay here. */
export function restrictedLine(external: External): string | null {
  return external?.restricted ? 'Edits stay in Codecast' : null;
}

/** The mark on a comment that was written where it could not go. */
export function commentNotSentMark(external: External): string | null {
  if (!external?.not_sent) return null;
  return `Not sent to ${NAMES[external.provider ?? ''] ?? 'the tracker'}`;
}
