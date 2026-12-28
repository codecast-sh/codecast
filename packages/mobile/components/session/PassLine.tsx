import { Fragment, useCallback, useState, type ReactNode } from 'react';
import { Pressable } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { EntityPill } from '@/components/EntityPill';
import { useTheme } from '@/constants/Theme';
import { mobileRelativeTime } from '@codecast/shared/render/mobileSessionStyle';
import type { PassRun } from '@codecast/web/lib/passRuns';

const SHOWN = 2;

/** The runs of passed turns the person opened, by the run's first message. */
export function useOpenPasses() {
  const [openPasses, setOpenPasses] = useState<ReadonlySet<string>>(() => new Set());
  const togglePass = useCallback((head: string) => setOpenPasses((prev) => {
    const next = new Set(prev);
    if (!next.delete(head)) next.add(head);
    return next;
  }), []);
  return { openPasses, togglePass };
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
          {'Passed'}
          {run.senders.slice(0, SHOWN).map((s, i) => (
            <Fragment key={s.sessionId ?? s.name}>
              {i ? ', ' : '  '}
              {s.sessionId ? <EntityPill shortId={s.sessionId} fallback={s.name} neutral /> : s.name}
            </Fragment>
          ))}
          {more > 0 ? ` +${more}` : ''}
        </RNText>
        {run.count > 1 && <RNText style={text}>×{run.count}</RNText>}
        <RNText style={[text, { marginLeft: 'auto' }]}>{mobileRelativeTime(run.at)}</RNText>
        {opens && <Feather name={open ? 'chevron-down' : 'chevron-right'} size={14} color={Theme.textDim} />}
      </Pressable>
      {children}
    </>
  );
}
