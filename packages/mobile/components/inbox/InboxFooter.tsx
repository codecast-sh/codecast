import { useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import type { SessionData } from '@/components/SessionItem';
import { HiddenSessionRow } from '@/components/inbox/HiddenSessionRow';
import { TriggerRows, stampTriggersSeen } from '@/components/TriggerDock';
import { isTriggerFailing, type TriggerRow } from '@codecast/web/components/triggerTasks';
import type { InboxSession } from '@codecast/web/store/inboxStore';
import { offersDone } from '@/lib/sessionVerbs';

/** What is out of the way, under the inbox list: the schedules, the stashed
 *  and the closed. One quiet line of counts, each opening its rows below. A
 *  pile with nothing in it has no cell. */
export function InboxFooter({ triggers, unreadTriggers, stashed, closed, heldKillId, onOpen, onRestore, onKill, onKillAllStashed }: {
  triggers: TriggerRow[];
  unreadTriggers: number;
  /** Stashed sessions as their top-level cards. */
  stashed: readonly InboxSession[];
  closed: readonly InboxSession[];
  /** The row whose kill waits behind the undo bar. */
  heldKillId: string | null;
  onOpen: (id: string) => void;
  onRestore: (id: string) => void;
  onKill: (session: InboxSession) => void;
  onKillAllStashed: () => void;
}) {
  const Theme = useTheme();
  const [open, setOpen] = useState<'triggers' | 'stashed' | 'closed' | null>(null);
  const failing = triggers.some((r) => isTriggerFailing(r.task));
  // One pile open at a time. Closing the schedules stamps them read; opening
  // leaves the "new" marks up.
  const toggle = (pile: 'triggers' | 'stashed' | 'closed') => {
    if (open === 'triggers') stampTriggersSeen();
    setOpen(open === pile ? null : pile);
  };
  if (triggers.length === 0 && stashed.length === 0 && closed.length === 0) return null;
  // A pile emptied while open (the last stashed session killed) closes with it.
  const shown = open === 'triggers' ? triggers.length > 0 : open === 'stashed' ? stashed.length > 0 : open === 'closed' ? closed.length > 0 : false;
  const cell = (pile: 'triggers' | 'stashed' | 'closed', label: string, count: number, extra?: ReactNode) => count === 0 ? null : (
    <TouchableOpacity
      style={[styles.cell, pile === 'triggers' && styles.cellWide]}
      onPress={() => toggle(pile)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityState={{ expanded: shown && open === pile }}
    >
      <Text style={[styles.cellText, shown && open === pile && styles.cellOpen, pile === 'triggers' && failing && { color: Theme.red }]} numberOfLines={1}>
        {label} <Text style={styles.count}>{count}</Text>{extra}
      </Text>
    </TouchableOpacity>
  );
  return (
    <View>
      <View style={styles.row}>
        {cell('triggers', 'Triggers', triggers.length, unreadTriggers > 0 ? <Text style={styles.cellNew}>{`  ${unreadTriggers} new`}</Text> : null)}
        {cell('stashed', 'Hidden', stashed.length)}
        {cell('closed', 'Archive', closed.length)}
      </View>
      {shown && open === 'triggers' && <TriggerRows rows={triggers} />}
      {shown && open === 'stashed' && (
        <View style={styles.rows}>
          {stashed.map((s) => (
            <HiddenSessionRow
              key={s._id}
              session={s as SessionData}
              variant="stashed"
              onPress={() => onOpen(s._id)}
              onRestore={() => onRestore(s._id)}
              onKill={offersDone(s) ? () => onKill(s) : undefined}
              held={heldKillId === s._id}
            />
          ))}
          <TouchableOpacity onPress={onKillAllStashed} style={styles.killAll} activeOpacity={0.7} accessibilityRole="button">
            <Text style={styles.killAllText}>Finish all hidden sessions</Text>
          </TouchableOpacity>
        </View>
      )}
      {shown && open === 'closed' && (
        <View style={styles.rows}>
          {closed.slice(0, 100).map((s) => (
            <HiddenSessionRow
              key={s._id}
              session={s as SessionData}
              variant="closed"
              onPress={() => onOpen(s._id)}
              onRestore={() => onRestore(s._id)}
            />
          ))}
          {closed.length > 100 && <Text style={styles.more}>+{closed.length - 100} more</Text>}
        </View>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.md,
    paddingHorizontal: Spacing.lg,
    borderTopWidth: 1,
    borderTopColor: Theme.bgHighlight,
    marginTop: Spacing.sm,
  },
  cell: { minHeight: 44, justifyContent: 'center' },
  // The schedules' cell gives way first when the line is tight.
  cellWide: { flexShrink: 1, minWidth: 0 },
  cellText: { fontSize: 13, color: Theme.textMuted0, fontWeight: '500' },
  cellOpen: { color: Theme.text, fontWeight: '600' },
  cellNew: { fontSize: 12, fontWeight: '600', color: Theme.orange },
  count: { fontSize: 13, color: Theme.textMuted0, fontVariant: ['tabular-nums'] },
  rows: { backgroundColor: Theme.bgAlt },
  killAll: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 5,
    marginVertical: Spacing.sm,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Theme.red + '60',
  },
  killAllText: { fontSize: 12, fontWeight: '600', color: Theme.red },
  more: { fontSize: 13, color: Theme.textMuted0, textAlign: 'center', paddingVertical: 20 },
}));
