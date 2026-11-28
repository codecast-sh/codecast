// The session header's Triggers chip: the triggers that belong to this
// session, as the web strip above a conversation shows them
// (TriggerContextPanel). One trigger opens its screen on a tap; several open
// a list to pick from. Red when one is failing.
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { OptionSheet } from '@/components/OptionSheet';
import { chipShell, chipQuiet, chipText, CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { useTriggers } from '@codecast/web/hooks/useSyncTriggers';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { isConvexId } from '@codecast/web/store/inboxStore';
import { liveTriggersFor, triggersOfConversation } from '@codecast/web/components/triggerStrip';
import { isTriggerFailing, taskDisplayTitle, type TaskRow } from '@codecast/web/components/triggerTasks';
import { describeTaskCadence, taskStateLabel } from '@codecast/web/components/triggerCadence';
import { api as _api } from '@codecast/convex/convex/_generated/api';
const api = _api as any;

export function SessionTriggersChip({ conversationId, sessionId, agentTaskId }: {
  conversationId: string | null;
  sessionId?: string | null;
  agentTaskId?: string | null;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const now = useCoarseNow(30_000);
  const { tasks } = useTriggers();
  // Triggers armed under another account reach only the per-conversation query.
  const { data: foreign } = useQueryNoThrow(
    api.agentTasks.webListForConversation,
    conversationId && isConvexId(conversationId) ? { conversation_id: conversationId } : 'skip',
  );
  const live = useMemo(() => {
    if (!conversationId) return [];
    const matched = triggersOfConversation(tasks as TaskRow[], (foreign ?? []) as TaskRow[], conversationId, sessionId, agentTaskId);
    return liveTriggersFor(matched, null, conversationId, sessionId, agentTaskId);
  }, [tasks, foreign, conversationId, sessionId, agentTaskId]);
  const [listVisible, setListVisible] = useState(false);
  if (live.length === 0) return null;

  const open = (id: string) => {
    const t = live.find((x) => x._id === id);
    router.push(`/trigger/${t?.short_id ?? id}` as never);
  };
  const failing = live.some(isTriggerFailing);
  const color = failing ? Theme.red : Theme.orange;
  return (
    <>
      <Pressable
        onPress={() => (live.length === 1 ? open(live[0]._id) : setListVisible(true))}
        style={styles.chip}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={live.length === 1 ? `Trigger: ${taskDisplayTitle(live[0])}` : `${live.length} triggers`}
      >
        <FontAwesome name="clock-o" size={10} color={color} />
        <RNText style={styles.text} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {live.length === 1 ? 'Trigger' : `${live.length} triggers`}
        </RNText>
      </Pressable>
      <OptionSheet
        visible={listVisible}
        onClose={() => setListVisible(false)}
        title="Triggers"
        selectedKey={null}
        onSelect={open}
        options={live.map((t) => ({
          key: t._id,
          label: taskDisplayTitle(t),
          hint: t.status === 'scheduled' && t.run_at !== undefined ? taskStateLabel(t, now) : describeTaskCadence(t),
          leading: <FontAwesome name="clock-o" size={13} color={isTriggerFailing(t) ? Theme.red : Theme.orange} style={styles.rowIcon} />,
        }))}
      />
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  chip: { ...chipShell, ...chipQuiet(Theme) },
  text: { ...chipText, color: Theme.textMuted },
  rowIcon: { width: 20, marginRight: 10 },
}));
