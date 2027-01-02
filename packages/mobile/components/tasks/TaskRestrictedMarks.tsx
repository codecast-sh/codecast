// What the task screen says about a Jira issue under a security level
// (issue-sync S15): a quiet icon beside the title that edits stay in Codecast,
// and one on each comment that was written where it could not go. At rest a
// task carries neither. A press opens the words and the reason. Web draws the
// same two, its words on hover.
import { Alert, Pressable } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Spacing, useTheme } from '@/constants/Theme';
import { commentNotSentMark, markLabel, restrictedMark, type QuietMarkWords } from '@/lib/restrictedMarks';

function QuietMark({ mark, icon, testID, style }: { mark: QuietMarkWords; icon: 'lock' | 'cloud-off'; testID: string; style?: object }) {
  const theme = useTheme();
  return (
    <Pressable onPress={() => Alert.alert(mark.words, mark.why)} accessibilityRole="button" accessibilityLabel={markLabel(mark)} hitSlop={10} testID={testID} style={style}>
      <Feather name={icon} size={12} color={theme.textMuted0} />
    </Pressable>
  );
}

/** The restricted mark, beside the issue it is about (TaskTitleLines). */
export function RestrictedLine({ external }: { external?: { restricted?: boolean } | null }) {
  const mark = restrictedMark(external);
  return mark ? <QuietMark mark={mark} icon="lock" testID="task-restricted" style={{ alignSelf: 'flex-start', marginBottom: Spacing.xs }} /> : null;
}

export function CommentNotSent({ external }: { external?: { provider?: string; not_sent?: boolean; not_sent_why?: string } | null }) {
  const mark = commentNotSentMark(external);
  return mark ? <QuietMark mark={mark} icon="cloud-off" testID="comment-not-sent" /> : null;
}
