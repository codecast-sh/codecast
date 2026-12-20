// What a priority's sessions pushed to main, on a priority screen's History
// (components/priorities/Items DoneTimeline), the phone's twin of web
// components/priorities/ShipLines: one line per push, the first commit's
// subject, "+N commits" when it carried more, and a chip for each place it
// went (lib/priorityShips shipChip), each opening that deploy's own screen. A
// session that finished that day carries its lines under its own History row
// (ShipLines); any other day's pushes are one "Shipped from <session>" entry
// (ShipHistoryEntry). Past SHIPS_SHOWN lines, the rest fold under "+N more".
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityShip } from '@codecast/shared/contracts/priorities';
import type { ShipGroup } from '@codecast/web/lib/priorityTimeline';
import { SHIPS_SHOWN, moreCommits, shipChip, type ShipTone } from '@codecast/web/lib/priorityShips';
import { mixColor } from '@/lib/solColor';
import { mobileEntityRoute } from '@/lib/linkRoutes';
import { GAP, RANK } from './timelineParts';

const TIME = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** A chip is 22pt tall; its press reaches 44pt (PrioritiesToolbar FACE_SLOP). */
const CHIP_H = 22;
const CHIP_SLOP = { top: (44 - CHIP_H) / 2, bottom: (44 - CHIP_H) / 2 };

/** A day's pushes of one session, each one line with its chips. */
export function ShipLines({ ships }: { ships: readonly PriorityShip[] }) {
  const Theme = useTheme();
  const router = useRouter();
  const [all, setAll] = useState(false);
  const shown = all ? ships : ships.slice(0, SHIPS_SHOWN);
  const hidden = ships.length - shown.length;
  const tone = (t: ShipTone) => {
    const c = t === 'live' ? Theme.green : t === 'moving' ? Theme.yellow : t === 'bad' ? Theme.red : Theme.textDim;
    return { backgroundColor: mixColor(c, t === 'waiting' ? 8 : 14, Theme.bg), color: c };
  };
  return (
    <RNView style={styles.lines} testID="priorities-ship-lines">
      {shown.map((s) => (
        <RNView key={s.key} style={styles.line} testID={`priorities-ship-${s.key}`}>
          <RNText style={[styles.subject, { color: Theme.text }]}>
            {s.subject}
            {moreCommits(s) ? <RNText style={{ color: Theme.textDim }}>{`  ${moreCommits(s)}`}</RNText> : null}
          </RNText>
          <RNView style={styles.chips}>
            {s.targets.length === 0 ? (
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.chip, tone('waiting')]}>on main</RNText>
            ) : s.targets.map((target) => {
              const chip = shipChip(target, s.at);
              const { color, backgroundColor } = tone(chip.tone);
              return (
                <TouchableOpacity
                  key={target.target}
                  disabled={!chip.deploy}
                  onPress={() => { const to = chip.deploy && mobileEntityRoute('deploy', chip.deploy); if (to) router.push(to as never); }}
                  style={[styles.chipPress, { backgroundColor }]}
                  hitSlop={CHIP_SLOP}
                  accessibilityRole={chip.deploy ? 'link' : 'text'}
                  testID={`priorities-ship-chip-${target.target}`}
                >
                  <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.chipText, { color }]}>{chip.label}</RNText>
                </TouchableOpacity>
              );
            })}
          </RNView>
        </RNView>
      ))}
      {hidden > 0 || (all && ships.length > SHIPS_SHOWN) ? (
        <TouchableOpacity onPress={() => setAll((a) => !a)} style={styles.more} accessibilityRole="button" testID="priorities-ship-more">
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, { color: Theme.textDim }]}>{all ? 'Show less' : `+${hidden} more`}</RNText>
        </TouchableOpacity>
      ) : null}
    </RNView>
  );
}

/** A session's pushes on a day it did not finish: "Shipped from <session>", then its lines. */
export function ShipHistoryEntry({ group }: { group: ShipGroup<PriorityShip> }) {
  const Theme = useTheme();
  const router = useRouter();
  const session = group.ships[0].session;
  return (
    <RNView style={styles.entry} testID={`priorities-ship-entry-${group.key}`}>
      <RNView style={styles.nodeColumn}>
        <RNView style={[styles.node, { backgroundColor: Theme.bg, borderColor: Theme.green }]} />
      </RNView>
      <RNView style={styles.body}>
        <TouchableOpacity style={styles.head} onPress={() => { const to = mobileEntityRoute('session', session.id); if (to) router.push(to as never); }} accessibilityRole="link" testID="priorities-ship-session">
          <RNText style={[styles.headText, { color: Theme.textMuted }]} numberOfLines={2}>
            {'Shipped from '}
            <RNText style={[styles.lead, { color: Theme.text }]}>{session.title || session.short_id}</RNText>
          </RNText>
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.time, { color: Theme.textDim }]}>{TIME.format(group.at)}</RNText>
        </TouchableOpacity>
        <ShipLines ships={group.ships} />
      </RNView>
    </RNView>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  lines: { gap: 8, paddingBottom: 8 },
  line: { gap: 4 },
  subject: { fontSize: 13.5, lineHeight: 19 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  chipPress: { borderRadius: 4, paddingHorizontal: 6, minHeight: CHIP_H, justifyContent: 'center' },
  chipText: { fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
  chip: { fontSize: 12, lineHeight: 18, paddingHorizontal: 6, borderRadius: 4, overflow: 'hidden', alignSelf: 'flex-start' },
  more: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  meta: { fontSize: 12, lineHeight: 18 },
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: GAP },
  nodeColumn: { width: RANK, height: 44, alignItems: 'center', justifyContent: 'center' },
  node: { width: 10, height: 10, borderRadius: 5, borderWidth: 2 },
  body: { flex: 1, minWidth: 0 },
  head: { flexDirection: 'row', alignItems: 'baseline', gap: 8, minHeight: 44, paddingVertical: 13 },
  headText: { flex: 1, minWidth: 0, fontSize: 13.5, lineHeight: 18 },
  lead: { fontWeight: '500' },
  time: { flexShrink: 0, fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
}));
