// One Needs You card for several sessions stuck on the same machine's setup
// (contracts groupSharedBlockers), the phone's twin of web's
// components/inbox/SharedBlockerCard. The fix itself happens on that machine
// (Chrome, System Settings), so the phone lists the sessions waiting on it, asks
// the machine where setup stands (the check web's card runs), and only once it
// reads ready offers to tell every one of them to carry on.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { AGENT_SETUP_CONTINUE_MESSAGE, SHARED_BLOCKER_TITLE, type SharedBlockerGroup } from '@codecast/shared/contracts';
import { useInboxStore, type InboxSession } from '@codecast/web/store/inboxStore';
import { sessionTitleText } from '@codecast/web/lib/sessionCard';
import { useAgentToolSetup } from '@codecast/web/lib/useAgentToolSetup';

const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function SharedBlockerCard({ group, onOpen }: { group: SharedBlockerGroup<InboxSession>; onOpen: (conversationId: string) => void }) {
  useTheme();
  const setup = useAgentToolSetup({ conversationId: group.sessions[0]._id }, group.tool, true);
  const ready = setup.canAct && !!setup.status?.ready;
  const [continued, setContinued] = useState(false);
  const n = group.sessions.length;
  const continueAll = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setContinued(true);
    const send = useInboxStore.getState().sendMessage;
    for (const sess of group.sessions) send(sess._id, AGENT_SETUP_CONTINUE_MESSAGE[group.tool]);
  };
  return (
    <View style={styles.card} accessibilityLabel={`${SHARED_BLOCKER_TITLE[group.tool]}, ${n} sessions waiting`}>
      <Text style={styles.title}>{ready ? "Ready to continue" : SHARED_BLOCKER_TITLE[group.tool]}</Text>
      <Text style={styles.meta}>{n} sessions waiting · since {clock(group.since)}</Text>
      <View style={styles.list}>
        {group.sessions.map((sess) => (
          <TouchableOpacity key={sess._id} onPress={() => onOpen(sess._id)} style={styles.session} accessibilityRole="button">
            <Text style={styles.sessionText} numberOfLines={1}>{sessionTitleText(sess) || 'Untitled session'}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {ready ? (
        <TouchableOpacity onPress={continueAll} disabled={continued} style={[styles.button, continued && styles.buttonDone]} accessibilityRole="button">
          <Text style={styles.buttonText}>{continued ? `Told ${n} sessions to continue` : `Fixed: tell all ${n} to continue`}</Text>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity onPress={() => void setup.check()} disabled={!setup.canAct || setup.checking} style={[styles.button, styles.buttonWait]} accessibilityRole="button">
          <Text style={styles.buttonWaitText}>{setup.checking ? 'Checking the machine…' : 'Not fixed yet · check again'}</Text>
        </TouchableOpacity>
      )}
      {setup.error ? <Text style={styles.error}>{setup.error}</Text> : null}
    </View>
  );
}

const styles = themedStyles((Theme) =>
  StyleSheet.create({
    card: {
      marginHorizontal: 12,
      marginVertical: 6,
      borderRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: Theme.orange,
      borderLeftWidth: 2,
      backgroundColor: Theme.card,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    title: { fontSize: 15, fontWeight: '600', color: Theme.text },
    meta: { fontSize: 12.5, color: Theme.textMuted, marginTop: 2 },
    list: { marginTop: 6, borderLeftWidth: 2, borderLeftColor: Theme.border, paddingLeft: 10 },
    session: { minHeight: 44, justifyContent: 'center' },
    sessionText: { fontSize: 14, color: Theme.textMuted },
    button: { marginTop: 8, minHeight: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: Theme.green },
    buttonDone: { opacity: 0.5 },
    buttonText: { fontSize: 14, fontWeight: '500', color: Theme.green },
    buttonWait: { borderColor: Theme.border },
    buttonWaitText: { fontSize: 14, color: Theme.textMuted },
    error: { fontSize: 12.5, color: Theme.red, marginTop: 6 },
  }),
);
