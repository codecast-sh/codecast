// The phone's twin of web components/priorities/PriorityGoalLine (design doc
// pl-1202): under the title of a priority its session runs, its goal on one
// line, led by its own glyph (web GoalGlyph, drawn natively), a flag, dashed
// with "No goal agreed yet" while none is written; opening the priority's screen,
// which holds the goal whole. It never draws the session's state: the session
// shows among the work while it needs you (web lib/priorityList workModel).
// And the priority screen's Goal section, Open session and Discuss with
// orchestrator. Every press opens a native screen.
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { seedComposer } from '@codecast/web/lib/composerPrefill';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { goalParts, type PrioritySessionLine } from '@codecast/web/lib/priorityList';
import { GoalGlyph } from '@codecast/web/components/priorities/GoalGlyph';
import { SessionStatusMark } from '@/components/marks';
import { SvgGlyph } from '@/components/marks/WebGlyph';
import { svgOf } from '@/lib/webSvg';
import { prioritySessionRoute } from '@/lib/prioritiesList';

/** The goal's glyph, a written goal's flag or the dashed one, drawn natively from web's. */
function GoalMark({ defined, size, testID }: { defined: boolean; size: number; testID?: string }) {
  const Theme = useTheme();
  const svg = svgOf(GoalGlyph, { defined });
  return <SvgGlyph viewBox={String(svg.attrs.viewBox ?? '0 0 24 24')} nodes={svg.children} root={svg.attrs} color={Theme.textDim} size={size} testID={testID} />;
}

/** Its goal line, opening the priority's screen; nothing for a priority no session runs. */
export function PriorityGoalLine({ row }: { row: Pick<PriorityRow, 'short_id' | 'session_run' | 'done_when'> }) {
  const Theme = useTheme();
  const router = useRouter();
  if (!row.session_run) return null;
  const goal = row.done_when?.trim();
  return (
    <TouchableOpacity
      style={styles.line}
      onPress={() => router.push(`/priority/${row.short_id}` as never)}
      activeOpacity={0.6}
      accessibilityRole="link"
      accessibilityLabel={goal ? `Goal: ${goal}. Opens the priority` : 'No goal agreed yet. Opens the priority'}
      testID={`priorities-goal-line-${row.short_id}`}
    >
      <RNView style={styles.mark}><GoalMark defined={!!goal} size={13} testID={goal ? 'priorities-goal' : 'priorities-no-goal'} /></RNView>
      <RNText style={[styles.text, { color: goal ? Theme.textMuted : Theme.textDim }]} numberOfLines={1}>{goal || 'No goal agreed yet'}</RNText>
    </TouchableOpacity>
  );
}

/** The priority screen's Goal: a small heading, then its conditions as a quiet list, or "No goal agreed yet". */
export function GoalSection({ goal }: { goal: string | undefined }) {
  const parts = goal?.trim() ? goalParts(goal) : [];
  return (
    <RNView style={styles.section} testID="priority-goal">
      <RNView style={styles.head}>
        <GoalMark defined={parts.length > 0} size={11} />
        <RNText style={styles.headText}>GOAL</RNText>
      </RNView>
      {parts.length === 0 ? <RNText style={styles.empty} testID="priority-goal-empty">No goal agreed yet</RNText> : null}
      {parts.length === 1 ? <RNText style={styles.part} testID="priority-goal-part">{parts[0]}</RNText> : null}
      {parts.length > 1 ? parts.map((p, i) => (
        <RNView key={i} style={styles.bulleted}>
          <RNView style={styles.bullet} />
          <RNText style={[styles.part, styles.bulletText]} testID="priority-goal-part">{p}</RNText>
        </RNView>
      )) : null}
    </RNView>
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

/**
 * The priority screen's Discuss with orchestrator (web PriorityGoalLine's
 * hover action): its own session's screen with the composer started on the
 * goal, or on agreeing one, under whatever draft it already held, and only
 * once however often it is pressed. Nothing is sent. Nothing when no session
 * runs it for the reader.
 */
export function DiscussButton({ session, goal }: { session?: PrioritySessionLine; goal: boolean }) {
  const Theme = useTheme();
  const router = useRouter();
  const route = session ? prioritySessionRoute(session) : null;
  if (!session || !route) return null;
  const discuss = () => {
    // The session that opens (the href's target, which a live verdict can move on from the row's own).
    const opens = session.href.startsWith('/conversation/') ? session.href.slice('/conversation/'.length) : session.id;
    const store = useInboxStore.getState();
    // Web's seed (lib/composerPrefill): under the draft already there, never twice. Display state, as web's composer seeds: synced once edited.
    const text = seedComposer(store.getDraft(opens)?.draft_message ?? '', false, { fill: '', add: goal ? 'About the goal: ' : "Let's agree on a goal: " });
    if (text != null) store.setDraft(opens, { ...store.getDraft(opens), draft_message: text }, { seed: true });
    router.push(route as never);
  };
  return (
    <TouchableOpacity style={styles.button} onPress={discuss} accessibilityRole="button" testID="priority-discuss">
      <Feather name="message-square" size={13} color={Theme.textMuted} />
      <RNText style={[styles.buttonText, { color: Theme.text }]}>Discuss with orchestrator</RNText>
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // One 44pt line, as an item's (components/priorities/Items): its 16pt mark column, then the words on one line.
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, minHeight: 44, paddingVertical: 13 },
  mark: { width: 16, height: 18, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18 },
  section: { gap: 6, marginBottom: 16 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headText: { fontSize: 11, fontWeight: '600', letterSpacing: 0.6, color: Theme.textDim },
  empty: { fontSize: 14, lineHeight: 20, color: Theme.textDim },
  part: { fontSize: 14, lineHeight: 20, color: Theme.textMuted },
  bulleted: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  bullet: { width: 4, height: 4, borderRadius: 2, marginTop: 8, backgroundColor: Theme.textDim, opacity: 0.7 },
  bulletText: { flex: 1, minWidth: 0 },
  button: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 8, minHeight: 44, paddingHorizontal: 14, borderRadius: 8,
    backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight,
  },
  buttonText: { fontSize: 14, fontWeight: '600' },
}));
