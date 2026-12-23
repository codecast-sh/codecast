// What the task screen says about a Jira issue under a security level
// (issue-sync S14): one line under the title that edits stay in Codecast, and
// a mark on each comment that was written where it could not go. Web draws the
// same two beside the issue link and in its comment stream.
import { StyleSheet } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { Spacing, Theme } from '@/constants/Theme';
import { commentNotSentMark, restrictedLine } from '@/lib/restrictedMarks';
import { TaskPriorityLine } from '@/components/tasks/TaskPriorityLine';

/** The restricted line, then the priority line, under the title. */
export function TaskHeadLines({ task }: { task: { external?: { restricted?: boolean } | null; short_id?: string; plan?: { short_id?: string } | null } }) {
  const line = restrictedLine(task.external);
  return (
    <>
      {line ? <RNText style={styles.line} testID="task-restricted">{line}</RNText> : null}
      <TaskPriorityLine task={task} />
    </>
  );
}

export function CommentNotSent({ external, style }: { external?: { provider?: string; not_sent?: boolean } | null; style?: object }) {
  const mark = commentNotSentMark(external);
  return mark ? <RNText style={style} testID="comment-not-sent">{mark}</RNText> : null;
}

const styles = StyleSheet.create({
  line: { fontSize: 12, color: Theme.textMuted0, marginBottom: Spacing.xs },
});
