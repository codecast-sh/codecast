// What the task screen says about a Jira issue under a security level
// (issue-sync S15): a quiet icon beside the title that edits stay in Codecast,
// and one on each comment that was written where it could not go. At rest a
// task carries neither. A press opens the words and the reason. Web draws the
// same two, its words on hover.
import { Pressable, type PressableProps } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Spacing, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { commentNotSentMark, markLabel, restrictedMark, type QuietMarkWords } from '@/lib/restrictedMarks';

function QuietMark({ mark, icon, testID, style, hitSlop = 16 }: { mark: QuietMarkWords; icon: 'lock' | 'cloud-off'; testID: string; style?: object; hitSlop?: PressableProps['hitSlop'] }) {
  const theme = useTheme();
  return (
    <Pressable onPress={() => appAlert(mark.words, mark.why)} accessibilityRole="button" accessibilityLabel={markLabel(mark)} hitSlop={hitSlop} testID={testID} style={style}>
      <Feather name={icon} size={12} color={theme.textMuted0} />
    </Pressable>
  );
}

/** The restricted mark, beside the issue it is about (TaskTitleLines). Its touch target is 44 pt and stops short of the issue link on its left. */
export function RestrictedLine({ external }: { external?: { restricted?: boolean } | null }) {
  const mark = restrictedMark(external);
  return mark ? <QuietMark mark={mark} icon="lock" testID="task-restricted" hitSlop={{ top: 16, bottom: 16, left: 10, right: 22 }} style={{ marginBottom: Spacing.xs }} /> : null;
}

export function CommentNotSent({ external }: { external?: { provider?: string; not_sent?: boolean; not_sent_why?: string } | null }) {
  const mark = commentNotSentMark(external);
  return mark ? <QuietMark mark={mark} icon="cloud-off" testID="comment-not-sent" /> : null;
}
