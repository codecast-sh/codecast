// The phone's twin of web components/priorities/PrioritySessionLines (design
// doc pl-1202, Approved look): under the title of a priority its session
// runs, its session's open card, yellow, opening the decision's screen to be
// answered; then its done condition, led by the session's state while it has
// one to show and by the done condition's flag while it sleeps (web
// lib/priorityList doneLineMark), lighter than the work, opening the session.
// A teammate reads the done condition alone, led by the flag: they are not
// told the session. And the priority screen's Open session. Every press opens
// a native screen (lib/prioritiesList prioritySessionRoute, sessionCardRoute).
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { NO_DONE_WHEN, doneLineMark, openCardIdOf, type PrioritySessionLine } from '@codecast/web/lib/priorityList';
import { useInboxStore, type SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { SessionStatusMark } from '@/components/marks';
import { prioritySessionRoute, sessionCardRoute } from '@/lib/prioritiesList';

type Decisions = Record<string, SessionDecisionItem | undefined>;

/** Its session's open card from the store (the decision queue's home), subscribed by its id alone. */
function useOpenCard(sessionId: string): SessionDecisionItem | undefined {
  const id = useInboxStore((s) => openCardIdOf(s.sessionDecisions as Decisions, sessionId));
  return useInboxStore((s) => (id ? (s.sessionDecisions as Decisions)[id] : undefined));
}

/** The card line while it has one, then the done line always (NO_DONE_WHEN until a goal is agreed); nothing for a priority no session runs. */
export function PrioritySessionLines({ row, session }: { row: Pick<PriorityRow, 'short_id' | 'session_run' | 'done_when'>; session?: PrioritySessionLine }) {
  if (!row.session_run) return null;
  return (
    <RNView testID={`priorities-session-lines-${row.short_id}`}>
      {session && <OwnCardLine sessionId={session.id} />}
      <DoneLine row={row} doneWhen={row.done_when} session={session} />
    </RNView>
  );
}

function OwnCardLine({ sessionId }: { sessionId: string }) {
  const card = useOpenCard(sessionId);
  return card ? <CardLine decision={card} /> : null;
}

/** The card line: a pending decision's glyph and its question, in yellow, opening the decision's screen. */
function CardLine({ decision }: { decision: SessionDecisionItem }) {
  const Theme = useTheme();
  const router = useRouter();
  const route = sessionCardRoute(decision._id);
  return (
    <TouchableOpacity
      style={styles.line}
      onPress={route ? () => router.push(route as never) : undefined}
      disabled={!route}
      activeOpacity={0.6}
      accessibilityRole="link"
      accessibilityLabel={`Needs you: ${decision.question}`}
      testID={`priorities-session-card-${decision.short_id ?? decision._id}`}
    >
      <RNView style={styles.mark}><Feather name="help-circle" size={13} color={Theme.yellow} /></RNView>
      <RNText style={[styles.text, { color: Theme.yellow }]}>{decision.question}</RNText>
    </TouchableOpacity>
  );
}

/** The done line: the done condition, led by its session's state or the flag, muted; on its owner's row it opens the session. */
function DoneLine({ row, doneWhen, session }: { row: Pick<PriorityRow, 'short_id'>; doneWhen?: string; session?: PrioritySessionLine }) {
  const Theme = useTheme();
  const router = useRouter();
  const mark = doneLineMark(session);
  const route = session ? prioritySessionRoute(session) : null;
  const words = doneWhen || NO_DONE_WHEN;
  const body = (
    <>
      <RNView style={styles.mark} testID={`priorities-done-mark-${row.short_id}`}>
        {mark === 'flag' ? <Feather name="flag" size={12} color={Theme.textDim} testID="priorities-done-flag" /> : <SessionStatusMark status={mark} size={12} />}
      </RNView>
      <RNText style={[styles.text, { color: doneWhen ? Theme.textMuted : Theme.textDim }]}>{words}</RNText>
    </>
  );
  if (!route) return <RNView style={styles.line} testID={`priorities-done-line-${row.short_id}`}>{body}</RNView>;
  return (
    <TouchableOpacity
      style={styles.line}
      onPress={() => router.push(route as never)}
      activeOpacity={0.6}
      accessibilityRole="link"
      accessibilityLabel={`${doneWhen ? `Done when: ${doneWhen}` : words}. Opens its session`}
      testID={`priorities-done-line-${row.short_id}`}
    >
      {body}
    </TouchableOpacity>
  );
}

/** The priority screen's Open session: its own session's screen, its state beside the words. Nothing when no session runs it for the reader. */
export function OpenSessionButton({ session }: { session?: PrioritySessionLine }) {
  const Theme = useTheme();
  const router = useRouter();
  const route = session ? prioritySessionRoute(session) : null;
  if (!session || !route) return null;
  return (
    <TouchableOpacity style={styles.button} onPress={() => router.push(route as never)} accessibilityRole="button" testID="priority-open-session">
      <SessionStatusMark status={session.mark} size={12} />
      <RNText style={[styles.buttonText, { color: Theme.text }]}>Open session</RNText>
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // One 44pt line, as an item's (components/priorities/Items): its 16pt mark column, then the words, wrapping.
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, minHeight: 44, paddingVertical: 13 },
  mark: { width: 16, height: 18, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18 },
  button: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 8, minHeight: 44, paddingHorizontal: 14, borderRadius: 8,
    backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight,
  },
  buttonText: { fontSize: 14, fontWeight: '600' },
}));
