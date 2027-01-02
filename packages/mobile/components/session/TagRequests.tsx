// Teammates someone @-tagged who cannot see this private session (convex
// sessionTags.ts), above the phone's composer as on the web's
// (CollabRequestBanner). The runner brings one in after the same review as the
// web's, as an alert (AGENTS.md, consequential presses), or dismisses the
// request; whoever tagged them sees that it waits on the runner. A teammate
// who can send here has Revoke beside them, as on the web, which ends both.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useStoredQuery } from '@codecast/web/hooks/useStoredQuery';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { sessionBringInLedger, tagRequestWords, type TagRequest } from '@codecast/web/components/consequential/sessionBringInLedger';
import { accessGrantWords } from '@codecast/web/components/consequential/accessRequestLedger';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { Text as RNText } from '@/components/Themed';
import { appAlert } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

type Row = TagRequest & { grant_id: string; status: string; wants?: 'read' };

export function TagRequests({ conversationId }: { conversationId: string }) {
  useTheme();
  const rows = (useStoredQuery(api.collab.collabRequests, { conversation_id: conversationId }).data ?? []) as Row[];
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const title = useInboxStore((s) => ((s.conversations[conversationId] ?? s.sessions[conversationId]) as { title?: string } | undefined)?.title);
  const decide = useMutation(api.collab.decideSendAccess);
  const revoke = useMutation(api.collab.revokeSendAccess);
  const [busy, setBusy] = useState<string | null>(null);
  const tagged = rows.filter((r) => r.status === 'requested' && r.tagged_by);
  const granted = rows.filter((r) => r.status === 'granted');
  if (!tagged.length && !granted.length) return null;

  // Bring in's own label shows only for a bring-in; a Dismiss in flight just holds both buttons.
  const busyOn = (r: Row) => busy === r.grant_id || busy === `bring:${r.grant_id}`;
  const act = (id: string, run: () => Promise<unknown>, failed: string) => {
    setBusy(id);
    void run().catch((e) => { if (!wasDispatchFailureReported(e)) showNotice(failed); }).finally(() => setBusy(null));
  };

  const bringIn = (r: Row) => {
    const name = r.grantee_name || 'A teammate';
    const l = sessionBringInLedger([name], title || 'This session');
    appAlert(l.name, ledgerLines(l).join('\n'), [
      { text: l.keep ?? 'Cancel', style: 'cancel' },
      {
        text: l.confirm,
        onPress: () => act(`bring:${r.grant_id}`, () => useInboxStore.getState().bringIntoSession(conversationId, [String(r.grantee_user_id)])
          .then((res: any) => showNotice(res?.error ?? (res?.brought?.length ? `Brought in ${name}` : `${name} is no longer on this team`))), `Couldn't bring in ${name}`),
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
              <TouchableOpacity style={[styles.button, busyOn(r) && styles.busy]} disabled={busyOn(r)} onPress={() => bringIn(r)} accessibilityRole="button">
                <RNText style={styles.buttonText}>{busy === `bring:${r.grant_id}` ? 'Bringing in…' : 'Bring in'}</RNText>
              </TouchableOpacity>
              <TouchableOpacity disabled={busyOn(r)} onPress={() => act(r.grant_id, () => decide({ grant_id: r.grant_id as any, allow: false }), "Couldn't dismiss the request")} accessibilityRole="button" hitSlop={8}>
                <RNText style={styles.dismiss}>Dismiss</RNText>
              </TouchableOpacity>
            </>
          ) : null}
        </RNView>
      ))}
      {granted.map((r) => (
        <RNView key={r.grant_id} style={[styles.bar, styles.grantedBar]} testID="send-grant">
          <RNText style={styles.text} numberOfLines={1}>{`${r.grantee_name || 'A teammate'} ${accessGrantWords(r)}`}</RNText>
          <TouchableOpacity disabled={busy === r.grant_id} onPress={() => act(r.grant_id, () => revoke({ grant_id: r.grant_id as any }), "Couldn't revoke access")} accessibilityRole="button" hitSlop={8}>
            <RNText style={[styles.dismiss, busy === r.grant_id && styles.busy]}>Revoke</RNText>
          </TouchableOpacity>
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
  busy: { opacity: 0.5 },
  grantedBar: { borderColor: Theme.border, backgroundColor: Theme.bgAlt },
}));
