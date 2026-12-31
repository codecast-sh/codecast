// The phone's twin of web components/priorities/PriorityGoalLine (design doc
// pl-1202): under a priority's title, its goal on one
// line, led by its own glyph (web GoalGlyph, drawn natively), a flag, dashed
// with "No goal agreed yet" while none is written; opening the priority's screen,
// which holds the goal whole. The line says the goal's brief (`goal_brief`,
// display only) when its session wrote one, else the done condition itself.
// Its session's progress estimate sits at its end, a short bar and its percent.
// An evaluating priority's line wears the flag filled in the rank's cyan and, at
// its end, when its session next checks the goal ("in 40m", "check due"; web
// lib/priorityList checkLabel). It never draws the session's state: the session
// shows among the work while it needs you (web lib/priorityList workModel).
// At its right end its owner has a 44pt icon: Start orchestrator, opening the
// new session sheet, which starts nothing until its first message is sent, or,
// once there is one (a closed one too), Discuss with orchestrator, opening its
// session. With no goal and none started, Start orchestrator is the whole line.
// And the priority screen's Goal section, Start orchestrator, Go to orchestrator session and Discuss with
// orchestrator. Every press opens a native screen.
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { seedComposer } from '@codecast/web/lib/composerPrefill';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { progressWord, type PriorityProgress, type PriorityRow } from '@codecast/shared/contracts/priorities';
import { relTimeShort } from '@codecast/shared/time';
import { checkLabel, goalParts, type PrioritySessionLine } from '@codecast/web/lib/priorityList';
import { useNowWhen } from '@codecast/web/hooks/useCoarseNow';
import { GoalGlyph } from '@codecast/web/components/priorities/GoalGlyph';
import { SessionStatusMark } from '@/components/marks';
import { SvgGlyph } from '@/components/marks/WebGlyph';
import { svgOf } from '@/lib/webSvg';
import { prioritySessionRoute } from '@/lib/prioritiesList';
import { mixColor } from '@/lib/solColor';
import { openCompose } from '@/lib/compose';
import { useCanStartOrchestrator } from '@codecast/web/hooks/useCanStartOrchestrator';

/** The goal's glyph, a written goal's flag or the dashed one, drawn natively from web's; filled in the rank's cyan while its session evaluates the goal. */
function GoalMark({ defined, evaluating, size, testID }: { defined: boolean; evaluating?: boolean; size: number; testID?: string }) {
  const Theme = useTheme();
  const svg = svgOf(GoalGlyph, { defined, evaluating });
  return <SvgGlyph viewBox={String(svg.attrs.viewBox ?? '0 0 24 24')} nodes={svg.children} root={svg.attrs} color={evaluating ? mixColor(Theme.cyan, 70, Theme.text) : Theme.textDim} size={size} testID={testID} />;
}

/**
 * Lucide's Hourglass, the Evaluating section header's mark (web PrioritySections), as nodes: lucide-react sits
 * in web's node_modules alone, where a phone file cannot resolve it, so its four strokes are copied here.
 */
const HOURGLASS = ['M5 22h14', 'M5 2h14', 'M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22', 'M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2']
  .map((d) => ({ tag: 'path', attrs: { d }, children: [] }));
const STROKE = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' };

/** The Evaluating section header's hourglass: the priorities whose work is done, their sessions checking each goal against real use. */
export function HourglassMark({ size, testID }: { size: number; testID?: string }) {
  const Theme = useTheme();
  return <SvgGlyph viewBox="0 0 24 24" nodes={HOURGLASS} root={STROKE} color={Theme.textDim} size={size} testID={testID} />;
}

const startOrchestrator = (row: Pick<PriorityRow, 'short_id'>) => openCompose(null, [], { priority: row.short_id, orchestrator: true });

/** The goal line's action at its right end, a 44pt icon: words there would take half the line from the goal. */
function LineAction({ icon, label, onPress, testID }: { icon: 'edit' | 'message-square'; label: string; onPress: () => void; testID: string }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={styles.action} onPress={onPress} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      <Feather name={icon} size={15} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

/** Its goal line, opening the priority's screen, with its owner's Start or Discuss with orchestrator at the end, or Start orchestrator alone while there is no goal; nothing where there is no goal, no session and none to start. `session` is its own session's line. */
export function PriorityGoalLine({ row, session }: { session?: PrioritySessionLine; row: Pick<PriorityRow, 'short_id' | 'mine' | 'session_id' | 'session_run' | 'done_when' | 'goal_brief' | 'status' | 'check_at' | 'progress'> }) {
  const Theme = useTheme();
  const router = useRouter();
  const canStart = useCanStartOrchestrator(row);
  const goal = row.goal_brief?.trim() || row.done_when?.trim();
  const discuss = useDiscuss(row.mine ? session : undefined, !!goal);
  if (!goal && canStart) {
    return (
      <TouchableOpacity style={styles.line} onPress={() => startOrchestrator(row)} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel="Start orchestrator" testID={`priorities-start-orchestrator-${row.short_id}`}>
        <RNView style={styles.mark}><Feather name="edit" size={13} color={Theme.textDim} /></RNView>
        <RNText style={[styles.text, { color: Theme.textDim }]} numberOfLines={1}>Start orchestrator</RNText>
      </TouchableOpacity>
    );
  }
  if (!goal && !row.session_run && !row.session_id) return null;
  const evaluating = row.status === 'evaluating';
  const line = (
    <TouchableOpacity
      style={[styles.line, styles.goal]}
      onPress={() => router.push(`/priority/${row.short_id}` as never)}
      activeOpacity={0.6}
      accessibilityRole="link"
      accessibilityLabel={`${goal ? `Goal: ${goal}.` : 'No goal agreed yet.'}${row.progress ? ` ${row.progress.pct}% done.` : ''} Opens the priority`}
      testID={`priorities-goal-line-${row.short_id}`}
    >
      <RNView style={styles.mark}>
        {evaluating
          ? <GoalMark defined evaluating size={13} testID="priorities-evaluating" />
          : <GoalMark defined={!!goal} size={13} testID={goal ? 'priorities-goal' : 'priorities-no-goal'} />}
      </RNView>
      <RNText style={[styles.text, { color: goal ? Theme.textMuted : Theme.textDim }]} numberOfLines={1} testID="priorities-goal-text">{goal || 'No goal agreed yet'}</RNText>
      {row.progress ? <ProgressMeter progress={row.progress} /> : null}
      {evaluating && row.check_at != null ? <CheckAt at={row.check_at} /> : null}
    </TouchableOpacity>
  );
  return (
    <RNView style={styles.row}>
      {line}
      {discuss ? <LineAction icon="message-square" label="Discuss with orchestrator" onPress={discuss} testID={`priorities-discuss-${row.short_id}`} />
        : canStart ? <LineAction icon="edit" label="Start orchestrator" onPress={() => startOrchestrator(row)} testID={`priorities-start-orchestrator-${row.short_id}`} /> : null}
    </RNView>
  );
}

/** When its session next checks the goal, at the line's right end; its own clock, so only it re-renders as the label moves. */
function CheckAt({ at }: { at: number }) {
  const Theme = useTheme();
  const now = useNowWhen((t) => checkLabel(at, t), 30_000);
  const label = checkLabel(at, now);
  return (
    <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.check, { color: label === 'check due' ? Theme.textMuted : Theme.textDim }]} numberOfLines={1} testID="priorities-check-at">
      {label}
    </RNText>
  );
}

/** A bar `width` wide filled to the percent, in the rank's cyan (web PriorityProgress Bar). */
function Bar({ pct, width }: { pct: number; width: number }) {
  const Theme = useTheme();
  return (
    <RNView style={[styles.bar, { width, backgroundColor: mixColor(Theme.borderLight, 60, Theme.bg) }]}>
      <RNView style={[styles.barFill, { width: `${Math.max(0, Math.min(100, pct))}%`, backgroundColor: mixColor(Theme.cyan, 70, Theme.text) }]} />
    </RNView>
  );
}

/** The goal line's estimate at its end: its percent alone, "~" when its session is unsure; a phone row is too narrow for the bar web shows beside it (web PriorityProgress ProgressMeter). */
function ProgressMeter({ progress }: { progress: PriorityProgress }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.meter} testID="priorities-goal-progress">
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.check, { color: Theme.textDim }]}>{progressWord(progress)}</RNText>
    </RNView>
  );
}

const ago = (age: string) => (age === 'now' ? 'just now' : `${age} ago`);

/** Under the screen's goal: the estimate with its confidence and age, then its basis; or that a goal change reset it (web PriorityProgress ProgressSummary). */
function ProgressSummary({ progress, reset }: { progress?: PriorityProgress; reset?: boolean }) {
  const Theme = useTheme();
  const now = useNowWhen((n) => (progress ? relTimeShort(progress.at, n) : ''), 60_000);
  if (!progress) return reset ? <RNText style={styles.empty} testID="priority-progress-reset">Reset by new goal · not estimated yet</RNText> : null;
  return (
    <RNView style={styles.summary} testID="priority-progress">
      <RNView style={styles.meter}>
        <Bar pct={progress.pct} width={80} />
        <RNText style={[styles.check, { color: Theme.textMuted }]}>{`${progress.pct}% done · ${progress.confidence} confidence · ${ago(relTimeShort(progress.at, now))}`}</RNText>
      </RNView>
      <RNText style={styles.part} testID="priority-progress-basis">{progress.basis}</RNText>
    </RNView>
  );
}

/** The priority screen's Goal: a small heading (its flag filled while its session evaluates the goal, as the list's line), then its conditions as a quiet list, or "No goal agreed yet". */
export function GoalSection({ goal, evaluating, progress, reset }: { goal: string | undefined; evaluating?: boolean; progress?: PriorityProgress; reset?: boolean }) {
  const parts = goal?.trim() ? goalParts(goal) : [];
  return (
    <RNView style={styles.section} testID="priority-goal">
      <RNView style={styles.head}>
        {evaluating
          ? <GoalMark defined evaluating size={11} testID="priority-goal-evaluating" />
          : <GoalMark defined={parts.length > 0} size={11} />}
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
      <ProgressSummary progress={progress} reset={reset} />
    </RNView>
  );
}

/** The priority screen's Start orchestrator, for its owner while none was ever started. */
export function StartOrchestratorButton({ row }: { row: Pick<PriorityRow, 'short_id' | 'mine' | 'status' | 'session_id'> }) {
  const Theme = useTheme();
  if (!useCanStartOrchestrator(row)) return null;
  return (
    <TouchableOpacity style={styles.button} onPress={() => startOrchestrator(row)} accessibilityRole="button" accessibilityLabel="Start orchestrator" testID="priority-start-orchestrator">
      <Feather name="edit" size={13} color={Theme.textMuted} />
      <RNText style={[styles.buttonText, { color: Theme.text }]}>Start orchestrator</RNText>
    </TouchableOpacity>
  );
}

/** The priority screen's Go to orchestrator session: its own session's screen, its state beside the words. Nothing when no session runs it for the reader. */
export function OpenSessionButton({ session }: { session?: PrioritySessionLine }) {
  const Theme = useTheme();
  const router = useRouter();
  const route = session ? prioritySessionRoute(session) : null;
  if (!session || !route) return null;
  return (
    <TouchableOpacity style={styles.button} onPress={() => router.push(route as never)} accessibilityRole="button" testID="priority-open-session">
      <SessionStatusMark status={session.mark} size={12} />
      <RNText style={[styles.buttonText, { color: Theme.text }]}>Go to orchestrator session</RNText>
    </TouchableOpacity>
  );
}

/**
 * Discuss with orchestrator's press (web PriorityGoalLine's hover action): its
 * own session's screen, a closed one too, with the composer started on the
 * goal, or on agreeing one, under whatever draft it already held, and only
 * once however often it is pressed. Nothing is sent. Null when it has no
 * session the reader can open.
 */
function useDiscuss(session: PrioritySessionLine | undefined, goal: boolean): (() => void) | null {
  const router = useRouter();
  const route = session ? prioritySessionRoute(session) : null;
  if (!session || !route) return null;
  return () => {
    // The session that opens (the href's target, which a live verdict can move on from the row's own).
    const opens = session.href.startsWith('/conversation/') ? session.href.slice('/conversation/'.length) : session.id;
    const store = useInboxStore.getState();
    // Web's seed (lib/composerPrefill): under the draft already there, never twice. Display state, as web's composer seeds: synced once edited.
    const text = seedComposer(store.getDraft(opens)?.draft_message ?? '', false, { fill: '', add: goal ? 'About the goal: ' : "Let's agree on a goal: " });
    if (text != null) store.setDraft(opens, { ...store.getDraft(opens), draft_message: text }, { seed: true });
    router.push(route as never);
  };
}

/** The priority screen's Discuss with orchestrator (useDiscuss); nothing when no session runs it for the reader. */
export function DiscussButton({ session, goal }: { session?: PrioritySessionLine; goal: boolean }) {
  const Theme = useTheme();
  const discuss = useDiscuss(session, goal);
  if (!discuss) return null;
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
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  goal: { flex: 1, minWidth: 0 },
  action: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  mark: { width: 16, height: 18, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18 },
  check: { flexShrink: 0, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
  section: { gap: 6, marginBottom: 16 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  headText: { fontSize: 11, fontWeight: '600', letterSpacing: 0.6, color: Theme.textDim },
  empty: { fontSize: 14, lineHeight: 20, color: Theme.textDim },
  part: { fontSize: 14, lineHeight: 20, color: Theme.textMuted },
  bulleted: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  bullet: { width: 4, height: 4, borderRadius: 2, marginTop: 8, backgroundColor: Theme.textDim, opacity: 0.7 },
  bulletText: { flex: 1, minWidth: 0 },
  meter: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 },
  bar: { height: 4, borderRadius: 2, overflow: 'hidden' },
  barFill: { position: 'absolute', top: 0, bottom: 0, left: 0, borderRadius: 2 },
  summary: { gap: 2, marginTop: 4 },
  button: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 8, minHeight: 44, paddingHorizontal: 14, borderRadius: 8,
    backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight,
  },
  buttonText: { fontSize: 14, fontWeight: '600' },
}));
