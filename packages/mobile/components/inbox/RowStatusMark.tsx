// A session row's status mark: web's mark (components/marks) for the state
// web's card reads (lib/sessionStatus). Rows hold still (web's listRowsHoldStill).
import { railRowPlacement, useInboxStore } from '@codecast/web/store/inboxStore';
import { sessionStatusOf, type ActivityKind } from '@codecast/web/lib/sessionStatus';
import { pendingDecisionConvIds } from '@codecast/web/lib/decisionQueue';
import { useI18n } from '@codecast/web/hooks/useI18n';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { SessionStatusMark } from '@/components/marks';
import type { RowPlacementProps, SessionData } from '@/components/SessionItem';

/** The state comes from where the list placed the row, or from the row's own
 *  placement when the list places nothing, lifted to Needs you by a decision
 *  pending for you, as the inbox's placement lifts it. A subagent drawn under
 *  its parent reads as web's nested card does. A Dormant row takes the
 *  inbox's split (`activity`, lib/inboxActivity): Working by its own work,
 *  Shipping, or Sleeping, as web's rail draws it. */
export function RowStatusMark({ session, blocked, activity = null, placedBucket, placedState, pendingSend, underParent }: { session: SessionData; blocked: boolean; activity?: ActivityKind | null } & RowPlacementProps) {
  const asking = useInboxStore((s) => !placedBucket && askingConvIds(s).has(session._id));
  const now = Date.now();
  const placement = placedBucket ? { bucket: placedBucket, state: placedState } : railRowPlacement(session as any, now);
  return <SessionStatusMark status={sessionStatusOf({ row: session as any, placement: placement as never, now, live: { pendingSend, blocked, asking }, nested: underParent, activity })} />;
}

// The conversations a decision waits on you in, once per decisions snapshot:
// every row's selector runs on every store write, so each is a set lookup.
const askingCache = new WeakMap<object, { me: string | null; ids: Set<string> }>();
function askingConvIds(s: ReturnType<typeof useInboxStore.getState>): Set<string> {
  const decisions = s.sessionDecisions as never as object;
  const me = s.currentUser?._id ? String(s.currentUser._id) : null;
  const hit = askingCache.get(decisions);
  if (hit && hit.me === me) return hit.ids;
  const ids = pendingDecisionConvIds(decisions as never, me);
  askingCache.set(decisions, { me, ids });
  return ids;
}

/** A temporary session's clock on its list row: drawn only while it is active (an expired one is hidden from the lists). */
export function TemporaryRowMark({ id, color }: { id: string; color: string }) {
  const { t } = useI18n();
  const active = useInboxStore((s) => s.temporarySessions?.[id]?.phase === 'active');
  return active ? <FontAwesome name="clock-o" size={10} color={color} accessibilityLabel={t('Ephemeral')} /> : null;
}

/** The mark of a session that runs without memory on its list row (the row's own `no_memory`, set at birth and never off). */
export function NoMemoryRowMark({ id, color }: { id: string; color: string }) {
  const { t } = useI18n();
  const on = useInboxStore((s) => (s.sessions[id] as { no_memory?: boolean } | undefined)?.no_memory === true);
  return on ? <FontAwesome name="chain-broken" size={10} color={color} accessibilityLabel={t('Isolated')} /> : null;
}
