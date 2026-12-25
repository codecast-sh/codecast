// What the task screen says about a Jira issue under a security level
// (issue-sync S14): one line under the title that edits stay in Codecast, and
// a mark on each comment that was written where it could not go. Web draws the
// same two beside the issue link and in its comment stream.
import { StyleSheet } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { Spacing, Theme } from '@/constants/Theme';
import { commentNotSentMark, restrictedLine } from '@/lib/restrictedMarks';

/** The restricted line, beside the issue it is about (TaskTitleLines). */
export function RestrictedLine({ external }: { external?: { restricted?: boolean } | null }) {
  const line = restrictedLine(external);
  return line ? <RNText style={styles.line} testID="task-restricted">{line}</RNText> : null;
}

export function CommentNotSent({ external, style }: { external?: { provider?: string; not_sent?: boolean } | null; style?: object }) {
  const mark = commentNotSentMark(external);
  return mark ? <RNText style={style} testID="comment-not-sent">{mark}</RNText> : null;
}

const styles = StyleSheet.create({
  line: { fontSize: 12, color: Theme.textMuted0, marginBottom: Spacing.xs },
});
