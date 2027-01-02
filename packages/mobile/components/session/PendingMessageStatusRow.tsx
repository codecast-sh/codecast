import { Pressable, StyleSheet, View as RNView } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { HeldSendRow, machineOfflineLine, useMessageMachine } from '@/components/HeldSendRow';
import { hostedConnectionWords } from '@codecast/web/components/conversation/HostedConnection';
import type { ConnectionChipCopy } from '@codecast/web/hooks/useAppOffline';
import { cancelPendingSend } from '@codecast/web/lib/cancelPendingSend';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { pendingCancelRef, pendingMessageHoldReason, pendingMessageUnconfirmed } from '@codecast/web/lib/pendingBanner';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { mobilePendingStatusKind } from '@/lib/pendingMessageStatus';

export type PendingStatusItem = {
  _id: string;
  _clientId?: string;
  _isOptimistic?: boolean;
  _isQueued?: boolean;
  _isFailed?: boolean;
  content?: string;
};

export function PendingMessageStatusRow({
  conversationId,
  item,
  conversationPending,
  hosted,
  agentMidTurn,
  linkDown,
  retryFailedSend,
  showToast,
}: {
  conversationId: string;
  item: PendingStatusItem;
  conversationPending: any;
  hosted: boolean;
  agentMidTurn: boolean;
  linkDown: ConnectionChipCopy | null;
  retryFailedSend: (clientId: string, content: string) => void;
  showToast: (msg: string) => void;
}) {
  const Theme = useTheme();
  const offline = machineOfflineLine(useMessageMachine(conversationId));
  const isQueued = !!item._isQueued;
  const isPending = !!item._isOptimistic || isQueued;
  const key = item._clientId ?? item._id;
  const isUnconfirmed = isPending && pendingMessageUnconfirmed(key, conversationPending);
  const holdReason = isPending ? pendingMessageHoldReason(key, conversationPending) : undefined;
  const kind = mobilePendingStatusKind({
    isUnconfirmed,
    isFailed: item._isFailed,
    isPending,
    isQueued,
    holdReason,
    hosted,
    agentMidTurn,
  });

  if (!kind) return null;

  const onResendUnconfirmed = () => {
    if (item._clientId) {
      retryFailedSend(item._clientId, item.content ?? '');
      return;
    }
    void useInboxStore.getState().retryPendingMessage(conversationId, pendingCancelRef(item._id, conversationPending)).then(
      (status) => {
        if (status === 'cancelled' || status === 'not_found') showToast('This message is no longer waiting');
        else if (status === 'delivered' || status === 'injected') showToast('This message has already reached the session');
      },
      (e) => { if (!wasDispatchFailureReported(e)) showToast("Couldn't resend. Check your connection and try again."); },
    );
  };

  const onCancelUnconfirmed = () => {
    void cancelPendingSend(conversationId, pendingCancelRef(key, conversationPending), item.content).catch((e) => {
      if (!wasDispatchFailureReported(e)) showToast("Couldn't cancel. Check your connection and try again.");
    });
  };

  if (kind === 'held' && holdReason) return <HeldSendRow conversationId={conversationId} reason={holdReason} showToast={showToast} />;

  if (kind === 'unconfirmed') {
    return (
      <RNView style={styles.row}>
        <FontAwesome name="exclamation-circle" size={11} color={Theme.orange} />
        <RNText style={[styles.text, { color: Theme.orange }]}>
          {hosted ? "Your assistant hasn't picked this up yet" : "No confirmation from the agent yet"}
        </RNText>
        <Pressable onPress={onResendUnconfirmed} hitSlop={8} accessibilityRole="button">
          <RNText style={[styles.text, { color: hosted ? Theme.text : Theme.cyan, fontWeight: '600' }]}>Resend</RNText>
        </Pressable>
        <Pressable onPress={onCancelUnconfirmed} hitSlop={8} accessibilityRole="button">
          <RNText style={[styles.text, { color: Theme.textDim }]}>Cancel</RNText>
        </Pressable>
      </RNView>
    );
  }

  if (kind === 'failed') {
    return (
      <RNView style={styles.row}>
        <FontAwesome name="exclamation-circle" size={11} color={Theme.red} />
        <RNText style={[styles.text, { color: Theme.red }]}>Failed to send</RNText>
        {item._clientId ? (
          <Pressable onPress={() => retryFailedSend(item._clientId!, item.content ?? '')} hitSlop={8} accessibilityRole="button">
            <RNText style={[styles.text, { color: hosted ? Theme.text : Theme.cyan, fontWeight: '600' }]}>Try again</RNText>
          </Pressable>
        ) : null}
      </RNView>
    );
  }

  // A message on its way draws no line, as on web. Only a lost link or a machine that is offline says so.
  const line = hosted ? linkDown && hostedConnectionWords(linkDown, true) : offline;
  if (!line) return null;
  return (
    <RNView style={styles.row}>
      <RNText style={[styles.text, { color: Theme.textDim }]}>
        {line}
      </RNText>
    </RNView>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-end',
    paddingHorizontal: 16,
    paddingTop: 2,
    paddingBottom: 4,
  },
  text: {
    fontSize: 10,
    fontStyle: 'italic',
  },
});
