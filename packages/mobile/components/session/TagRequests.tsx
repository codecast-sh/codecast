// Teammates someone @-tagged who cannot see this private session (convex
// sessionTags.ts), above the phone's composer as on the web's
// (CollabRequestBanner). The runner brings one in after the same review as the
// web's, as an alert (AGENTS.md, consequential presses), or dismisses the
// request; whoever tagged them sees that it waits on the runner.
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { sessionBringInLedger, tagRequestWords, type TagRequest } from '@codecast/web/components/consequential/sessionBringInLedger';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { Text as RNText } from '@/components/Themed';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { Spacing, themedStyles } from '@/constants/Theme';

type Row = TagRequest & { grant_id: string; status: string };

export function TagRequests({ conversationId }: { conversationId: string }) {
  const rows = (useQueryNoThrow(api.collab.collabRequests, { conversation_id: conversationId }).data ?? []) as Row[];
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const title = useInboxStore((s) => ((s.conversations[conversationId] ?? s.sessions[conversationId]) as { title?: string } | undefined)?.title);
  const decide = useMutation(api.collab.decideSendAccess);
  const tagged = rows.filter((r) => r.status === 'requested' && r.tagged_by);
  if (!tagged.length) return null;

  const bringIn = (r: Row) => {
    const name = r.grantee_name || 'A teammate';
    const l = sessionBringInLedger([name], title || 'This session');
    appAlert(l.name, ledgerLines(l).join('\n'), [
      { text: l.keep ?? 'Cancel', style: 'cancel' },
      {
        text: l.confirm,
        onPress: () => void useInboxStore.getState().bringIntoSession(conversationId, [String(r.grantee_user_id)])
          .then((res: any) => showNotice(res?.error ?? `Brought in ${name}`))
          .catch(() => {}),
      },
    ]);
  };

  return (
    <RNView>
      {tagged.map((r) => (
        <RNView key={r.grant_id} style={styles.bar} testID="tag-request">
          <RNText style={styles.text} numberOfLines={2}>{tagRequestWords(r, meId)}</RNText>
          {r.can_bring_in ? (
            <>
              <TouchableOpacity style={styles.button} onPress={() => bringIn(r)} accessibilityRole="button">
                <RNText style={styles.buttonText}>Bring in</RNText>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => void decide({ grant_id: r.grant_id as any, allow: false }).catch(() => {})} accessibilityRole="button" hitSlop={8}>
                <RNText style={styles.dismiss}>Dismiss</RNText>
              </TouchableOpacity>
            </>
          ) : null}
        </RNView>
      ))}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginHorizontal: Spacing.md,
    marginVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.cyan + '55',
    backgroundColor: Theme.cyan + '12',
  },
  text: { flex: 1, fontSize: 13, color: Theme.text },
  button: { paddingHorizontal: Spacing.md, paddingVertical: 7, borderRadius: 8, backgroundColor: Theme.green },
  buttonText: { fontSize: 13, fontWeight: '700', color: Theme.bg },
  dismiss: { fontSize: 13, color: Theme.textMuted },
}));
