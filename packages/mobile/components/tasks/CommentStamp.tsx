// The time of a comment on the task screen, and the quiet mark of one that was
// written where it could not go (TaskRestrictedMarks), in the one meta row.
import { Text as RNText } from '@/components/Themed';
import { formatRelativeTime } from '@/components/SessionItem';
import { CommentNotSent } from './TaskRestrictedMarks';

export function CommentStamp({ at, external, style }: { at?: unknown; external?: { provider?: string; not_sent?: boolean; not_sent_why?: string } | null; style?: object }) {
  return (
    <>
      {typeof at === 'number' && <RNText style={style}>{formatRelativeTime(at)}</RNText>}
      <CommentNotSent external={external} />
    </>
  );
}
