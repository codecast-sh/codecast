import { Fragment, useCallback, useMemo, useState, type ReactNode } from 'react';
import { Pressable } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { EntityPill } from '@/components/EntityPill';
import { useTheme } from '@/constants/Theme';
import { mobileRelativeTime } from '@codecast/shared/render/mobileSessionStyle';
import { useFold } from '@codecast/web/hooks/useFold';
import { activityLabel, buildPassRuns, NO_PASS_RUNS, type PassRun } from '@codecast/web/lib/passRuns';
import type { Message, TimelineItem, UserMessageKind } from '@codecast/web/components/conversation/types';

const SHOWN = 2;

/**
 * The turns the agent passed on, each run one gray line on its first wake that
 * opens to the rows it stands for (web ConversationView draws the same).
 * Returns what a row draws in place of itself: the line (`drawRow` is the row
 * under it), null while its run is closed, or undefined for a row that draws
 * as usual. A run that holds the highlighted message stands open.
 */
export function usePassLines(on: boolean, rows: { timeline: readonly TimelineItem[]; kinds: ReadonlyMap<string, UserMessageKind> }, messages: readonly Message[]) {
  const passes = useMemo(() => (on ? buildPassRuns(rows.timeline, (id) => rows.kinds.get(id), messages) : NO_PASS_RUNS), [on, rows, messages]);
  const [openPasses, setOpenPasses] = useState<ReadonlySet<string>>(() => new Set());
  const togglePass = useCallback((head: string) => setOpenPasses((prev) => {
    const next = new Set(prev);
    if (!next.delete(head)) next.add(head);
    return next;
  }), []);
  return useCallback((id: string, highlighted: string | null | undefined, drawRow: () => ReactNode): ReactNode | undefined => {
    const head = passes.headOf.get(id);
    if (!head) return undefined;
    const open = openPasses.has(head) || (!!highlighted && passes.headOf.get(highlighted) === head);
    const run = passes.runs.get(id);
    if (run) return <PassLine run={run} open={open} onToggle={togglePass}>{open && drawRow()}</PassLine>;
    return open ? undefined : null;
  }, [passes, openPasses, togglePass]);
}

/** Turns another session or a trigger opened that the agent had nothing to say
 *  to, as one gray line (web's PassLine): who woke it, how often, and when.
 *  `children` is the row the line stands on, drawn while the run is open. */
export function PassLine({ run, open, onToggle, children }: { run: PassRun; open: boolean; onToggle: (head: string) => void; children?: ReactNode }) {
  const Theme = useTheme();
  const text = { fontSize: 12, color: Theme.textDim };
  const more = run.senders.length - SHOWN;
  // A pass whose turn stayed on screen has nothing behind it to open.
  const opens = run.count > 0;
  return (
    <>
      <Pressable
        testID="pass-line"
        onPress={opens ? () => onToggle(run.head) : undefined}
        disabled={!opens}
        hitSlop={{ top: 6, bottom: 6 }}
        accessibilityRole={opens ? 'button' : 'text'}
        accessibilityState={opens ? { expanded: open } : undefined}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6 }}
      >
        <Feather name="corner-down-right" size={12} color={Theme.textDim} />
        <RNText style={[text, { flexShrink: 1 }]} numberOfLines={1}>
          {run.activity ? activityLabel(run) : 'Passed'}
          {run.senders.slice(0, SHOWN).map((s, i) => (
            <Fragment key={s.sessionId ?? s.name}>
              {i ? ', ' : '  '}
              {s.sessionId ? <EntityPill shortId={s.sessionId} fallback={s.name} neutral /> : s.name}
            </Fragment>
          ))}
          {more > 0 ? ` +${more}` : ''}
        </RNText>
        {!run.activity && run.count > 1 && <RNText style={text}>×{run.count}</RNText>}
        <RNText style={[text, { marginLeft: 'auto' }]}>{run.at > 0 ? mobileRelativeTime(run.at) : ''}</RNText>
        {opens && <Feather name={open ? 'chevron-down' : 'chevron-right'} size={14} color={Theme.textDim} />}
      </Pressable>
      {children}
    </>
  );
}

// The message around the note already says when.
const NOTE_RUN: PassRun = { head: '', activity: 'internal', senders: [], count: 1, at: 0 };

/** A working note set among words for the person (web's InternalNote): the gray line in the note's place, opening to what it says. */
export function InternalNote({ text, children }: { text: string; children: ReactNode }) {
  const [open, toggle] = useFold(text);
  return (
    <PassLine run={NOTE_RUN} open={open} onToggle={toggle}>
      {open && children}
    </PassLine>
  );
}
