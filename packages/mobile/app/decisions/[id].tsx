import { useCallback, useMemo, useState } from 'react';
import { approveNeedsPresence } from '@codecast/shared/contracts/commandRun';
import { isPriorityCard } from '@codecast/shared/contracts/priorityCard';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { Text, TextInput } from '@/components/Themed';
import { Spacing, BorderRadius, themedStyles, useTheme } from '@/constants/Theme';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { QueueChip, askingSessionLine } from '@/components/decisions/QueueMeta';
import { PageEmbed } from '@/components/PageEmbed';
import { decisionWords } from '@codecast/shared/contracts/changeCard';
import { rosterEscalationTargets, useInboxStore, type DecisionAnswerInput, type SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { windowOrgTree } from '@codecast/web/store/orgSlice';
import { useDecisionQueue } from '@codecast/web/hooks/useDecisionQueue';
import { decisionQueueItems } from '@codecast/web/lib/decisionQueue';
import { useDecisionDraft } from '@codecast/web/hooks/useDecisionDraft';
import { useSyncDecisionDetail, useDecisionDetail } from '@codecast/web/hooks/useSyncDecisionDetail';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import type { AnswerDraft } from '@codecast/web/lib/decisionAnswer';
import { AnswerButton, AnswerControls, appAnswerLook } from '@/components/decisions/AnswerControls';
import { decisionAnswerLabel } from '@codecast/shared/contracts';
import { snoozeSheetItems } from '@/lib/snoozePick';
import { wakesLabel } from '@codecast/web/lib/priorities';
import { showActionSheet } from '@/lib/popups';
import { CHECKING_LABEL, CHECKING_NEXT, checkingAnswerableBy, isCheckingDecision } from '@codecast/shared/contracts/decisionChecking';

import { DecisionThread } from '@/components/decisions/DecisionThread';
import { FlowContext } from '@/components/flow/FlowContext';
import { useDecisionAnswer } from '@/components/decisions/DecisionCard';
import { teamMembersOf } from '@codecast/web/lib/activeTeam';

// One `cast decide` at a time. The queue (useDecisionQueue) is the same model
// web's stepper walks; this screen shows the decision named in the route and,
// once it is answered, skipped or dismissed, replaces itself with the next one
// in queue order. Answering is the store's answerDecision: the row flips
// locally and the answer is delivered into the asking session.
export default function DecisionScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const now = useCoarseNow(60_000);

  const queue = useDecisionQueue();
  const decideQueue = useMemo(() => queue.filter((i) => i.source === 'decide'), [queue]);
  const position = decideQueue.findIndex((i) => i.decisionId === id || i.shortId === id);
  const queued = position >= 0 ? decideQueue[position] : undefined;

  // The document body, the asking people and an answered row all come from
  // the detail feed; the queue item paints first from the store.
  useSyncDecisionDetail(id);
  const detail = useDecisionDetail(id);
  const row: SessionDecisionItem | undefined = useInboxStore((s) => {
    if (!id) return undefined;
    return s.sessionDecisions[id] ?? Object.values(s.sessionDecisions).find((d) => d.short_id === id);
  }) ?? detail?.decision;
  // An advisory ask sits outside the stacked queue (isStackedAsk) but is still
  // answerable when a link opens it; read it as a queue item from its row.
  const session = useInboxStore((s) => (row ? s.sessions[row.conversation_id] : undefined));
  // A card still with its readers is open to the people it asks (convex openToAnswer).
  const viewerId = useInboxStore((s) => s.currentUser?._id);
  const checkingForMe = checkingAnswerableBy(row, viewerId);
  const item = queued ?? (row && (row.status === 'pending' || checkingForMe) ? decisionQueueItems({ [row._id]: row }, session ? { [row.conversation_id]: session } : {}, () => true)[0] : undefined);
  const decisionId = item?.decisionId ?? row?._id ?? id ?? '';

  const [draft, patchDraft] = useDecisionDraft<AnswerDraft>(decisionId);
  const [handoff, setHandoff] = useState<'pass' | 'escalate' | null>(null);
  const snoozeDecision = useInboxStore((s) => s.snoozeDecision);
  const look = appAnswerLook(Theme);

  // The next decision after this one, wrapping, never this one.
  const nextId = useMemo(() => {
    const rest = decideQueue.filter((i) => i.decisionId !== decisionId);
    if (rest.length === 0) return null;
    const after = position >= 0 ? decideQueue.slice(position + 1).find((i) => i.decisionId !== decisionId) : undefined;
    return (after ?? rest[0]).decisionId ?? null;
  }, [decideQueue, decisionId, position]);

  const goNext = useCallback(() => {
    if (nextId) router.replace(`/decisions/${nextId}`);
    else router.back();
  }, [nextId, router]);

  const source = item ?? row;
  const answer = useDecisionAnswer(source, decisionId, goNext);

  if (!source) {
    return (
      <>
        <Stack.Screen options={{ title: 'Decision' }} />
        <View style={[styles.center, { backgroundColor: Theme.bg }]}>
          <Text style={styles.muted}>{detail === undefined ? 'Loading…' : 'This decision is gone.'}</Text>
        </View>
      </>
    );
  }

  const options = source.options ?? [];
  const kind = source.kind ?? 'single';
  const blocking = item ? item.blocking : !!row?.blocking;
  const defaultOption = item ? item.defaultOption : row?.default_option;
  const contextMd = item ? item.contextMd : row?.context_md;
  const reportSlug = item ? item.reportSlug : row?.report_slug;
  const words = decisionWords(contextMd, detail?.doc?.content);
  const otherText = draft.otherText ?? '';
  // A typed answer is the rare path: its box opens on request, or holds a saved draft.
  const writing = !!draft.otherOpen || !!otherText;

  const title = queued ? `${position + 1} of ${decideQueue.length}` : 'Decision';
  // A gate on a flow: the whole flow around the station that asks, every station one tap away.
  const runId = row?.workflow_run_id ?? null;
  const flow = runId ? <FlowContext runId={runId} focus={{ decisionId: row?._id ?? decisionId, nodeId: row?.gate_node_id }} /> : null;

  // Settled: say how, and move on.
  if (!item) {
    const settled = row && row.status !== 'pending'
      ? row.status === 'answered' ? `Answered: ${decisionAnswerLabel(row, row) ?? ''}` : row.status === 'withdrawn' ? 'The agent withdrew this question.' : isCheckingDecision(row) ? `${CHECKING_LABEL}. ${CHECKING_NEXT}` : 'Dismissed.'
      : 'This decision is no longer in your queue.';
    return (
      <>
        <Stack.Screen options={{ title, headerBackTitle: 'Back' }} />
        <ScrollView style={{ backgroundColor: Theme.bg }} contentContainerStyle={styles.body}>
          <Text style={styles.question}>{source.question}</Text>
          <Text style={styles.muted}>{settled}</Text>
          {/* Settled or not, the conversation that asked is one tap away. */}
          {row?.conversation_id ? (
            <TouchableOpacity onPress={() => router.push(`/session/${row.conversation_id}`)} hitSlop={8}>
              <Text style={styles.session} numberOfLines={1}>{row.session_title || 'Open the conversation'} ›</Text>
            </TouchableOpacity>
          ) : null}
          {flow}
          {nextId ? <AnswerButton look={look} label="Next decision" onPress={goNext} /> : null}
        </ScrollView>
      </>
    );
  }

  return (
    <>
      <Stack.Screen options={{ title, headerBackTitle: 'Back' }} />
      <KeyboardAvoidingView style={{ flex: 1, backgroundColor: Theme.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          <QueueChip item={item} now={now} />
          <Text style={styles.question} selectable>{item.question}</Text>
          {checkingForMe ? <Text style={styles.muted}>{`${CHECKING_LABEL}. ${CHECKING_NEXT}`}</Text> : null}
          {row ? <HandoffNote row={row} /> : null}
          {askingSessionLine(item) ? (
            <TouchableOpacity onPress={() => router.push(`/session/${item.conversationId}`)} hitSlop={8}>
              <Text style={styles.session} numberOfLines={1}>{askingSessionLine(item)} ›</Text>
            </TouchableOpacity>
          ) : null}
          {flow}

          {/* The reasoning folds, so the answers stay in reach without scrolling. */}
          {words ? (
            <CollapsibleBody fadeColor={Theme.bg} height={150} labels={['Read the whole decision', 'Show less']} toggleColor={Theme.blue}>
              <MarkdownContent text={words} baseStyle={styles.context} />
            </CollapsibleBody>
          ) : null}
          {reportSlug ? <PageEmbed slug={reportSlug} decision={decisionId} kicker="Report" height={360} /> : null}

          <AnswerControls decisionId={decisionId} decision={{ options, form: source.form, kind }} onAnswer={answer} look={look} proceedingWith={blocking ? undefined : defaultOption} guarded={(i) => approveNeedsPresence(source, i)} />

          {kind === 'single' && !writing ? (
            <TouchableOpacity onPress={() => patchDraft({ otherOpen: true })} hitSlop={8}>
              <Text style={styles.footerText}>Answer in your own words</Text>
            </TouchableOpacity>
          ) : null}
          {kind === 'single' && writing ? (
            <View style={styles.other}>
              <TextInput
                style={[styles.input, styles.otherInput]}
                value={otherText}
                onChangeText={(t) => patchDraft({ otherText: t })}
                placeholder="Your answer"
                autoFocus
                placeholderTextColor={Theme.inputPlaceholder}
                multiline
              />
              {otherText.trim() ? <AnswerButton look={look} label="Send" onPress={() => answer({ text: otherText.trim() })} /> : null}
            </View>
          ) : null}

          <View style={styles.footer}>
            <TouchableOpacity onPress={() => answer({ dismiss: true })} hitSlop={8}>
              <Text style={styles.footerText}>Dismiss</Text>
            </TouchableOpacity>
            {/* Out of the queue for a while (the choices everything that snoozes offers); a snoozed one says when it wakes. */}
            {row?.snoozed_until ? (
              <TouchableOpacity onPress={() => snoozeDecision(decisionId, null)} hitSlop={8}>
                <Text style={styles.footerText}>{wakesLabel(row.snoozed_until, now)} · Wake now</Text>
              </TouchableOpacity>
            ) : row?.in_queue ? (
              <TouchableOpacity onPress={() => showActionSheet('Snooze for', snoozeSheetItems(Date.now(), (until) => { snoozeDecision(decisionId, until); goNext(); }))} hitSlop={8}>
                <Text style={styles.footerText}>Snooze</Text>
              </TouchableOpacity>
            ) : null}
            {/* A priority card stays with its person: no Pass or Escalate (THE RULE on isPriorityCard). */}
            {isPriorityCard(row) ? null : (
              <>
                <TouchableOpacity onPress={() => setHandoff(handoff === 'pass' ? null : 'pass')} hitSlop={8}>
                  <Text style={[styles.footerText, handoff === 'pass' && { color: Theme.text }]}>Pass</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setHandoff(handoff === 'escalate' ? null : 'escalate')} hitSlop={8}>
                  <Text style={[styles.footerText, { color: Theme.orange }]}>Escalate</Text>
                </TouchableOpacity>
              </>
            )}
            {nextId ? (
              <TouchableOpacity onPress={goNext} hitSlop={8}>
                <Text style={styles.footerText}>Skip ›</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          {handoff ? <HandoffPanel key={handoff} mode={handoff} decisionId={decisionId} holderKey={row?.holder_key} onDone={goNext} /> : null}
          <DecisionThread decisionId={decisionId} conversationId={item?.conversationId ?? row?.conversation_id} />
        </ScrollView>
      </KeyboardAvoidingView>
    </>
  );
}

// Why it reached its owner, in the sender's words: an escalation, or a pass with a note.
function HandoffNote({ row }: { row: SessionDecisionItem }) {
  const Theme = useTheme();
  const up = row.escalated;
  const note = up?.note ?? row.passed_to?.note;
  const by = useInboxStore((s) => {
    const id = up?.by ?? row.passed_to?.by;
    const m = id ? teamMembersOf(s).find((u: any) => String(u._id) === id) : null;
    return m?.name ?? m?.email ?? null;
  });
  if (row.status !== 'pending' || !note) return null;
  return (
    <View style={[styles.handoffNote, { borderColor: up ? Theme.orange : Theme.borderLight }]}>
      <Text style={[styles.handoffLabel, { color: up ? Theme.orange : Theme.textMuted }]}>{up ? 'Escalated' : 'Passed'}{by ? ` by ${by}` : ''}</Text>
      <Text style={styles.context} selectable>{note}</Text>
    </View>
  );
}

// Pass: pick a teammate, add a note if you like. Escalate: to the owner's
// manager, else the admins, named before it goes, with a note it needs.
function HandoffPanel({ mode, decisionId, holderKey, onDone }: { mode: 'pass' | 'escalate'; decisionId: string; holderKey?: string; onDone: () => void }) {
  const Theme = useTheme();
  const [note, setNote] = useState('');
  const [to, setTo] = useState<string | null>(null);
  const meId = useInboxStore((s) => String(s.currentUser?._id ?? ''));
  const members = useInboxStore(teamMembersOf);
  const orgTree = useInboxStore((s) => windowOrgTree(s));
  const passDecision = useInboxStore((s) => s.passDecision);
  const escalateDecision = useInboxStore((s) => s.escalateDecision);
  const people = useMemo(() => (members ?? []).filter((m: any) => !m.is_bot && String(m._id) !== meId && holderKey !== `user:${m._id}`), [members, meId, holderKey]);
  const nameOf = (id: string) => { const m = (members ?? []).find((u: any) => String(u._id) === id); return m?.name ?? m?.email ?? 'a teammate'; };
  const upTo = useMemo(() => {
    const owner = holderKey?.startsWith('user:') ? holderKey.slice(5) : meId;
    return rosterEscalationTargets(owner, orgTree, members);
  }, [holderKey, meId, orgTree, members]);
  const escalating = mode === 'escalate';
  const ready = escalating ? !!note.trim() && upTo.length > 0 : !!to;
  const send = () => {
    if (!ready) return;
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    if (escalating) escalateDecision(decisionId, note);
    else passDecision(decisionId, { kind: 'user', id: to! }, note);
    onDone();
  };
  return (
    <View style={styles.other}>
      {escalating ? (
        <Text style={styles.muted}>To {upTo.length ? upTo.map(nameOf).join(', ') : 'nobody above you'}</Text>
      ) : (
        <View style={styles.people}>
          {people.map((m: any) => {
            const picked = to === String(m._id);
            return (
              <TouchableOpacity key={String(m._id)} onPress={() => setTo(picked ? null : String(m._id))} style={[styles.person, picked && { borderColor: Theme.blue }]}>
                <Text style={[styles.personText, picked && { color: Theme.blue }]}>{m.name ?? m.email}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}
      <TextInput
        style={[styles.input, styles.otherInput]}
        value={note}
        onChangeText={setNote}
        placeholder={escalating ? 'Why it goes up' : 'Note for them (optional)'}
        placeholderTextColor={Theme.inputPlaceholder}
        multiline
      />
      {ready ? <AnswerButton look={appAnswerLook(Theme)} label={escalating ? 'Escalate' : `Pass to ${nameOf(to!)}`} onPress={send} /> : null}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  body: { padding: Spacing.lg, gap: Spacing.md, paddingBottom: Spacing.xxxl * 2 },
  question: { fontSize: 19, lineHeight: 26, color: Theme.text, fontWeight: '600' },
  session: { fontSize: 12, color: Theme.textMuted0 },
  context: { fontSize: 14, lineHeight: 21, color: Theme.textSecondary },
  muted: { fontSize: 13, color: Theme.textMuted },
  input: {
    fontSize: 15,
    color: Theme.text,
    backgroundColor: Theme.card,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
  },
  other: { gap: Spacing.sm, marginTop: Spacing.sm },
  otherInput: { minHeight: 48, textAlignVertical: 'top' },
  footer: { flexDirection: 'row', justifyContent: 'space-between', marginTop: Spacing.lg },
  footerText: { fontSize: 14, color: Theme.textMuted },
  handoffNote: { borderLeftWidth: 2, paddingLeft: Spacing.md, gap: 2 },
  handoffLabel: { fontSize: 12, fontWeight: '600' },
  people: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  person: { borderWidth: 1, borderColor: Theme.borderLight, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, paddingVertical: 6 },
  personText: { fontSize: 14, color: Theme.text },
}));
