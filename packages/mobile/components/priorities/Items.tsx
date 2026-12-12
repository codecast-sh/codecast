// A priority's items as one flat list on the phone (web
// components/priorities/Items, the same model: lib/priorityList
// PriorityModel): its sessions, tasks and plans, best first (needs you,
// working, idle, not started), each one 44pt line in the app's own marks (a
// session's inbox mark, a task's status disc, the plan glyph), the whole line
// opening the native session, task or plan screen. A task a session stands
// for is that session's line, naming the task. Done items fold under one
// "N done" line that opens in place. On the list a row draws its first few
// open items (`limit`) and "N more" to its screen; the screen draws them all.
// A session's ⋯ holds Not this priority and Move to… for whoever may move it.
// The words are lib/prioritiesList's (itemMeta, itemFold, itemRoute).
import { memo, useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { sessionRowStatus, type ItemLine, type PriorityModel } from '@codecast/web/lib/priorityList';
import { lookup } from '@codecast/web/lib/liveEntities';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { appAlert, showActionSheet } from '@/lib/popups';
import { itemFold, itemLabel, itemMeta, itemRoute, itemTitle, sessionMenu, sessionTargets, workflowRef } from '@/lib/prioritiesList';
import { More, writes, type OwnOf } from './PriorityParts';

export const ItemList = memo(function ItemList({ model, now, own, limit, foldDone = true }: {
  model: PriorityModel;
  now: number;
  own: OwnOf;
  /** Draw at most this many open items, then "N more" to the priority's screen (the list); none: all of them (the screen). */
  limit?: number;
  /** Done items fold under "N done" (the list and the screen); off, they follow the open ones (a timeline entry, finished whole). */
  foldDone?: boolean;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const [doneOpen, setDoneOpen] = useState(false);
  const { row } = model;
  const fold = itemFold(model, limit);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const line = (item: ItemLine) => <ItemRow key={`${item.kind}:${item.id}`} row={row} item={item} now={now} own={own} />;
  if (fold.empty) {
    // The list read none of a cut row's items: its screen has them.
    return fold.empty === 'on_page'
      ? <Small label="Its items are on its screen" onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />
      : <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.nothing]} testID={`priorities-items-empty-${row.short_id}`}>Nothing linked yet</RNText>;
  }
  return (
    <RNView testID={`priorities-items-${row.short_id}`}>
      {fold.shown.map(line)}
      {!foldDone && fold.done.map(line)}
      {(fold.more > 0 || (fold.cut && limit != null)) && (
        <Small label={fold.more > 0 ? `${fold.more} more` : 'More on its screen'} onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />
      )}
      {foldDone && fold.done.length > 0 && (
        <>
          <TouchableOpacity
            onPress={() => setDoneOpen((o) => !o)}
            style={styles.small}
            accessibilityRole="button"
            accessibilityState={{ expanded: doneOpen }}
            testID={`priorities-items-done-${row.short_id}`}
          >
            <Feather name={doneOpen ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{fold.done.length} done</RNText>
          </TouchableOpacity>
          {doneOpen && <RNView testID={`priorities-items-done-list-${row.short_id}`}>{fold.done.map(line)}</RNView>}
        </>
      )}
    </RNView>
  );
});

/** A quiet 44pt press at the items' edge: "N more", "N done"'s twin. */
function Small({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.small} accessibilityRole="link" testID={testID}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{label}</RNText>
    </TouchableOpacity>
  );
}

/** One item: its mark, its title and what it says of itself, the whole line opening it; a session's ⋯ after it. */
const ItemRow = memo(function ItemRow({ row, item, now, own }: { row: PriorityRow; item: ItemLine; now: number; own: OwnOf }) {
  const Theme = useTheme();
  const router = useRouter();
  // A workflow step's title names its task or plan by id: read the store's title for it.
  const ref = item.kind === 'session' ? workflowRef(item.title) : null;
  const refTitle = useInboxStore((st) => (ref ? (lookup(ref.startsWith('pl-') ? (st as any).plans : st.tasks, ref)?.title as string | undefined) ?? '' : ''));
  const title = itemTitle(item, () => refTitle || undefined);
  const meta = itemMeta(item, now);
  const done = item.state === 'done';
  const dropped = item.kind === 'task' && item.status === 'dropped';
  const route = itemRoute(item);
  const actions = item.kind === 'session'
    ? sessionMenu(row, item, writes, {
      moveTo: () => {
        const targets = sessionTargets(row, own(row));
        if (targets.length === 0) return appAlert('No other priority', 'You have no other active priority to move it to.');
        showActionSheet('Move to', targets.map((p) => ({
          label: `${p.rank != null ? `#${p.rank} ` : ''}${p.title}`,
          onPress: () => writes.moveSession(item.short_id, row.short_id, p.short_id),
        })));
      },
    })
    : null;
  return (
    <RNView style={styles.row} testID={`priorities-item-${item.short_id}`}>
      <TouchableOpacity
        style={styles.press}
        onPress={route ? () => router.push(route as never) : undefined}
        disabled={!route}
        activeOpacity={0.6}
        accessibilityRole="link"
        accessibilityLabel={itemLabel(item, title, now)}
        testID={`priorities-item-open-${item.short_id}`}
      >
        <RNView style={styles.mark}><ItemMark item={item} /></RNView>
        {/* A phone gives the title the row's width: what it says of itself goes under it. */}
        <RNView style={styles.text}>
          <RNText style={[styles.title, done && { color: Theme.textDim }, dropped && styles.struck]} numberOfLines={2}>{title}</RNText>
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta} numberOfLines={1} testID={`priorities-item-meta-${item.short_id}`}>
            {meta.kind === 'session' ? (
              <>
                {meta.standsFor && <RNText style={codeFont}>{meta.standsFor}  </RNText>}
                <RNText style={meta.needsYou ? { color: Theme.yellow, fontWeight: '600' } : undefined}>{meta.word}</RNText> · {meta.age}
              </>
            ) : meta.kind === 'task' ? (
              <>
                {meta.critical && <RNText style={styles.critical}>Critical  </RNText>}
                {meta.word}
              </>
            ) : meta.word}
          </RNText>
        </RNView>
      </TouchableOpacity>
      {actions && <More label={`More for ${title}`} onPress={() => showActionSheet(title, actions)} testID={`priorities-item-menu-${item.short_id}`} />}
    </RNView>
  );
});

/** An item's mark: a session's inbox mark, a task's status disc, the plan glyph. */
export function ItemMark({ item }: { item: ItemLine }) {
  const Theme = useTheme();
  if (item.kind === 'session') return <SessionStatusMark status={sessionRowStatus(item).mark} size={12} />;
  if (item.kind === 'plan') return <Feather name="map" size={13} color={item.state === 'done' ? Theme.textDim : Theme.violet} />;
  return <TaskStatusMark status={item.status} size={13} />;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  press: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: 3 },
  mark: { width: 16, alignItems: 'center' },
  text: { flex: 1, minWidth: 0, gap: 1 },
  title: { fontSize: 13.5, color: Theme.text, lineHeight: 18 },
  struck: { textDecorationLine: 'line-through' },
  meta: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  critical: { fontWeight: '600', color: Theme.textMuted },
  small: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44 },
  nothing: { paddingVertical: 10 },
}));
