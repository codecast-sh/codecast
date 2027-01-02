import { useCallback, useMemo, useState } from 'react';
import { approveNeedsPresence } from '@codecast/shared/contracts/commandRun';
import { isPriorityCard } from '@codecast/shared/contracts/priorityCard';
import { Platform, ScrollView, StyleSheet, TouchableOpacity, View } from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import Feather from '@expo/vector-icons/Feather';
import { Text, TextInput } from '@/components/Themed';
import { Spacing, BorderRadius, themedStyles, useTheme } from '@/constants/Theme';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { UntilNote } from '@/components/decisions/UntilNote';
import { QueueChip, askingSessionLine } from '@/components/decisions/QueueMeta';
import { DesignHead, DesignStage } from '@/components/decisions/DesignStage';
import { isDesignCard } from '@codecast/shared/contracts/designCard';
import { chosenOptions } from '@codecast/web/lib/decisionLinks';
import { PageEmbed } from '@/components/PageEmbed';
import { decisionWords } from '@codecast/shared/contracts/changeCard';
import { rosterEscalationTargets, useInboxStore, type DecisionAnswerInput, type SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { windowOrgTree } from '@codecast/web/store/orgSlice';
import { useDecisionQueue } from '@codecast/web/hooks/useDecisionQueue';
import { decisionQueueItems } from '@codecast/web/lib/decisionQueue';
import { decisionQueueHref, decisionScope, decisionSetHref, nextOpenInSet, setPosition } from '@codecast/web/lib/decisions/decisionSet';
import { useDecisionSet } from '@codecast/web/hooks/useDecisionSet';
import { useSyncDecisionDetail, useDecisionDetail } from '@codecast/web/hooks/useSyncDecisionDetail';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { AnswerButton, AnswerControls, appAnswerLook } from '@/components/decisions/AnswerControls';
import { snoozeChoices } from '@codecast/shared/contracts/snooze';
import { isParkedDecision, type ParkedOn } from '@codecast/shared/contracts/decisionPark';
import { parkedOnOf, useParkCandidates } from '@codecast/web/hooks/useParkCandidates';
import { appPickDate } from '@/lib/popups';
import { wakesLabel } from '@codecast/web/lib/priorities';
import { CHECKING_LABEL, checkingNote, isCheckingDecision, UNPASSED_LABEL, unpassedNote } from '@codecast/shared/contracts/decisionChecking';

import { DecisionThread } from '@/components/decisions/DecisionThread';
import { FlowContext } from '@/components/flow/FlowContext';
import { DecisionSource } from '@/components/decisions/DecisionSource';
import { answeredWords, openToViewer, useDecisionAnswer } from '@/components/decisions/DecisionCard';
import { PLAN_OPEN_OPTIONS, planOfDecision } from '@/lib/planReviewRoute';
import { isOwnWordsTalk } from '@codecast/web/lib/decisionAnswer';
import { useOpenSessionAfterTalk } from '@/hooks/useOpenSessionAfterTalk';
import { usePushPickAnswer } from '@/hooks/usePushPickAnswer';
import { teamMembersOf } from '@codecast/web/lib/activeTeam';

const NO_SET: readonly string[] = [];

// One `cast decide` at a time. The queue (useDecisionQueue) is the same model
// web's stepper walks; this screen shows the decision named in the route. What
// follows it is what the route holds (web's lib/decisions/decisionSet): opened
// from the queue, the next one in queue order; as part of a set, the set's next
// open one; from a link or a notification, nothing, so answering goes back.
// Answering is the store's answerDecision: the row flips
// locally and the answer is delivered into the asking session.
export default function DecisionScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const { id, in: within, set: named } = useLocalSearchParams<{ id: string; in?: string; set?: string }>();
  const scope = useMemo(() => decisionScope({ get: (k) => (k === 'set' ? named : k === 'in' ? within : null) ?? null }), [named, within]);
  const now = useCoarseNow(60_000);

  const queue = useDecisionQueue();
  const decideQueue = useMemo(() => queue.filter((i) => i.source === 'decide'), [queue]);
  const position = decideQueue.findIndex((i) => i.decisionId === id || i.shortId === id);
  const queued = position >= 0 ? decideQueue[position] : undefined;

  // The document body, the asking people and an answered row all come from
  // the detail feed; the queue item paints first from the store.
  const { gone, decision: fresh } = useSyncDecisionDetail(id);
  const detail = useDecisionDetail(id);
  const row: SessionDecisionItem | undefined = useInboxStore((s) => {
    if (!id) return undefined;
    return s.sessionDecisions[id] ?? Object.values(s.sessionDecisions).find((d) => d.short_id === id);
  }) ?? detail?.decision;
  // An advisory ask sits outside the stacked queue (isStackedAsk) but is still
  // answerable when a link opens it; read it as a queue item from its row.
  const session = useInboxStore((s) => (row ? s.sessions[row.conversation_id] : undefined));
  // A card still with its readers is open to the people it asks (takesAnswerFrom), and reads as settled to anyone else.
  const viewerId = useInboxStore((s) => String(s.currentUser?._id ?? ''));
  const forMe = openToViewer(row, detail?.asked_users.length ? detail.asked_users.map((u) => u._id) : undefined, viewerId);
  const item = queued ?? (row && forMe ? decisionQueueItems({ [row._id]: row }, session ? { [row.conversation_id]: session } : {}, () => true)[0] : undefined);
  const decisionId = item?.decisionId ?? row?._id ?? id ?? '';

  const [handoff, setHandoff] = useState<'pass' | 'escalate' | 'park' | null>(null);
  const snoozeDecision = useInboxStore((s) => s.snoozeDecision);
  const look = appAnswerLook(Theme);

  // The next decision after this one, wrapping, never this one.
  const members = useDecisionSet(scope.kind === 'set' ? scope.set : id ? [id] : NO_SET);
  const setNext = scope.kind === 'set' ? nextOpenInSet(scope.set, [id, row?.short_id, row?._id], (r) => members.get(r) === 'open' || members.get(r) === 'loading') : null;
  const nextId = useMemo(() => {
    if (scope.kind !== 'queue') return setNext;
    const rest = decideQueue.filter((i) => i.decisionId !== decisionId);
    if (rest.length === 0) return null;
    const after = position >= 0 ? decideQueue.slice(position + 1).find((i) => i.decisionId !== decisionId) : undefined;
    return (after ?? rest[0]).decisionId ?? null;
  }, [scope, setNext, decideQueue, decisionId, position]);

  const goNext = useCallback(() => {
    if (nextId) router.replace((scope.kind === 'set' ? decisionSetHref(nextId, scope.set) : decisionQueueHref(nextId)) as never);
    else if (router.canGoBack()) router.back();
    else router.replace('/decisions');
  }, [nextId, scope, router]);

  const source = item ?? row;
  const openAfterTalk = useOpenSessionAfterTalk('replace');
  const afterAnswer = useCallback((input: DecisionAnswerInput) => {
    const convId = item?.conversationId ?? row?.conversation_id;
    if (convId && isOwnWordsTalk(row ?? { workflow_run_id: item?.runId }, input)) {
      openAfterTalk(convId);
      return;
    }
    goNext();
  }, [item?.conversationId, item?.runId, row, openAfterTalk, goNext]);
  const answer = useDecisionAnswer(source, decisionId, afterAnswer);
  // A number pressed on the push answers and stays: the card then reads "Answered: …", which is the receipt.
  const answerFromPush = useDecisionAnswer(source, decisionId);
  usePushPickAnswer(fresh, decisionId, !!item, answerFromPush);

  const inSet = scope.kind === 'set' ? setPosition(scope.set, [id, row?.short_id, row?._id]) : null;
  // A set is flipped through both ways, settled decisions included, as web's ‹ › does.
  const step = (to: string | null) => to && scope.kind === 'set' && router.replace(decisionSetHref(to, scope.set) as never);
  const setSteps = inSet ? {
    headerRight: () => (
      <View style={styles.steps}>
        <TouchableOpacity onPress={() => step(inSet.prev)} disabled={!inSet.prev} hitSlop={10} accessibilityLabel="Previous decision">
          <Feather name="chevron-left" size={24} color={inSet.prev ? Theme.blue : Theme.textDim} />
        </TouchableOpacity>
        <TouchableOpacity onPress={() => step(inSet.next)} disabled={!inSet.next} hitSlop={10} accessibilityLabel="Next decision">
          <Feather name="chevron-right" size={24} color={inSet.next ? Theme.blue : Theme.textDim} />
        </TouchableOpacity>
      </View>
    ),
  } : {};

  // A decision the server says is gone or not theirs shows none of the copy this phone holds; a set keeps its arrows.
  if (gone || !source) {
    return (
      <>
        <Stack.Screen options={{ title: inSet ? `${inSet.at + 1} of ${scope.kind === 'set' ? scope.set.length : 0}` : 'Decision', ...setSteps }} />
        <View style={[styles.center, { backgroundColor: Theme.bg }]}>
          <Text style={styles.muted}>{!gone && detail === undefined && members.get(id ?? '') !== 'missing' ? 'Loading…' : 'This decision is gone.'}</Text>
        </View>
      </>
    );
  }

  const options = planOfDecision(source as never) ? PLAN_OPEN_OPTIONS : source.options ?? [];
  const kind = source.kind ?? 'single';
  const blocking = item ? item.blocking : !!row?.blocking;
  const defaultOption = item ? item.defaultOption : row?.default_option;
  const contextMd = item ? item.contextMd : row?.context_md;
  const reportSlug = item ? item.reportSlug : row?.report_slug;
  const words = decisionWords(contextMd, detail?.doc?.content);

  const title = scope.kind === 'set' && inSet ? `${inSet.at + 1} of ${scope.set.length}` : scope.kind === 'queue' && queued ? `${position + 1} of ${decideQueue.length}` : 'Decision';
  // What started it and where its flow stands, every station one tap away. A priority card says its own source.
  const origin = !row ? null : !isPriorityCard(row) ? <DecisionSource decision={row} />
    : row.workflow_run_id ? <FlowContext runId={row.workflow_run_id} focus={{ decisionId: row._id, nodeId: row.gate_node_id }} /> : null;

  // A design card leads with its question, its pictures and their answers; who asked and the rest follow them.
  const design = !!row && isDesignCard(row);
  const designWords = words && !reportSlug ? <MarkdownContent text={words} baseStyle={styles.context} /> : null;

  // Settled: say how, and move on.
  if (!item) {
    const settled = row && row.status !== 'pending'
      ? row.status === 'answered' ? answeredWords(row) : row.status === 'withdrawn' ? 'The agent withdrew this question.' : isCheckingDecision(row) ? `${CHECKING_LABEL}. ${checkingNote(row, false)}` : 'Dismissed.'
      : 'This decision is no longer in your queue.';
    return (
      <>
        <Stack.Screen options={{ title, headerBackTitle: 'Back', ...setSteps }} />
        <ScrollView style={{ backgroundColor: Theme.bg }} contentContainerStyle={styles.body}>
          {design ? (
            <>
              <DesignHead words={designWords}><Text style={styles.question}>{source.question}</Text></DesignHead>
              <DesignStage decision={row} decisionId={decisionId} chosen={row.status === 'answered' ? chosenOptions(row) : undefined} />
            </>
          ) : <Text style={styles.question}>{source.question}</Text>}
          <Text style={styles.muted}>{settled}</Text>
          {/* Settled or not, the conversation that asked is one tap away. */}
          {row?.conversation_id ? (
            <TouchableOpacity onPress={() => router.push(`/session/${row.conversation_id}`)} hitSlop={8}>
              <Text style={styles.session} numberOfLines={1}>{row.session_title || 'Open the conversation'} ›</Text>
            </TouchableOpacity>
          ) : null}
          {origin}
          {nextId ? <AnswerButton look={look} label="Next decision" onPress={goNext} /> : null}
        </ScrollView>
      </>
    );
  }

  const controls = (
    <AnswerControls decisionId={decisionId} decision={{ options, form: source.form, kind, workflow_run_id: row?.workflow_run_id ?? item?.runId, card: row?.card, today_shots: row?.today_shots }} onAnswer={answer} look={look} proceedingWith={blocking ? undefined : defaultOption} guarded={(i) => approveNeedsPresence(source, i)} ownWords={!planOfDecision(source as never)} />
  );

  return (
    <>
      <Stack.Screen options={{ title, headerBackTitle: 'Back', ...setSteps }} />
      <KeyboardAvoidingView style={{ flex: 1, backgroundColor: Theme.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          {design ? (
            <>
              <DesignHead words={designWords}><Text style={styles.question} selectable>{item.question}</Text></DesignHead>
              {controls}
            </>
          ) : null}
          <QueueChip item={item} now={now} />
          {design ? null : <Text style={styles.question} selectable>{item.question}</Text>}
          {row && isCheckingDecision(row) ? <Text style={styles.muted}>{`${CHECKING_LABEL}. ${checkingNote(row, true)}`}</Text> : null}
          {row ? <UntilNote row={row} /> : null}
          {row?.unpassed ? (
            <>
              <Text style={[styles.muted, { color: Theme.yellow }]}>{`${UNPASSED_LABEL}. ${unpassedNote(row.unpassed)}`}</Text>
              {(row.checks ?? []).filter((c) => c.findings && c.verdict !== 'pass').map((c) => (
                <CollapsibleBody key={c.angle} fadeColor={Theme.bg} height={72} labels={['Read what they found', 'Show less']} toggleColor={Theme.blue}>
                  <MarkdownContent text={c.findings} baseStyle={styles.context} />
                </CollapsibleBody>
              ))}
            </>
          ) : null}
          {row ? <HandoffNote row={row} /> : null}
          {row ? <ParkNote row={row} now={now} /> : null}
          {askingSessionLine(item) ? (
            <TouchableOpacity onPress={() => router.push(`/session/${item.conversationId}`)} hitSlop={8}>
              <Text style={styles.session} numberOfLines={1}>{askingSessionLine(item)} ›</Text>
            </TouchableOpacity>
          ) : null}
          {origin}

          {/* The reasoning folds, so the answers stay in reach without scrolling. */}
          {words && !reportSlug && !design ? (
            <CollapsibleBody fadeColor={Theme.bg} height={150} labels={['Read the whole decision', 'Show less']} toggleColor={Theme.blue}>
              <MarkdownContent text={words} baseStyle={styles.context} />
            </CollapsibleBody>
          ) : null}
          {reportSlug ? <PageEmbed slug={reportSlug} decision={decisionId} whole words={words ? <MarkdownContent text={words} baseStyle={styles.context} /> : null} /> : null}

          {/* The person's own words lead; the options are shortcuts under them (CC-design-5). */}
          {design ? null : controls}

          {/* Talking to the session is a primary answer: its box sits right under the answers. */}
          <DecisionThread decisionId={decisionId} conversationId={item?.conversationId ?? row?.conversation_id} />

          <View style={styles.footer}>
            <TouchableOpacity onPress={() => answer({ dismiss: true })} hitSlop={8}>
              <Text style={styles.footerText}>Dismiss</Text>
            </TouchableOpacity>
            {/* Out of the queue until a time or until a task, plan or decision finishes, with a note; a parked one brings back. */}
            {row && isParkedDecision(row) ? (
              <TouchableOpacity onPress={() => snoozeDecision(decisionId, null)} hitSlop={8}>
                <Text style={styles.footerText}>Unpark</Text>
              </TouchableOpacity>
            ) : row?.in_queue ? (
              <TouchableOpacity onPress={() => setHandoff(handoff === 'park' ? null : 'park')} hitSlop={8}>
                <Text style={[styles.footerText, handoff === 'park' && { color: Theme.text }]}>Park</Text>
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
          {handoff === 'park' ? <ParkPanel decisionId={decisionId} onDone={() => { setHandoff(null); goNext(); }} /> : handoff ? <HandoffPanel key={handoff} mode={handoff} decisionId={decisionId} holderKey={row?.holder_key} onDone={goNext} /> : null}
        </ScrollView>
      </KeyboardAvoidingView>
    </>
  );
}

// A park's wait and note: what it waits on while parked, and the note once it came back.
function ParkNote({ row, now }: { row: SessionDecisionItem; now: number }) {
  const Theme = useTheme();
  const parked = isParkedDecision(row);
  if (row.status !== 'pending' || (!parked && !row.park_note)) return null;
  const on = row.parked_on;
  const label = !parked ? 'Back from parking' : on ? `Parked until ${on.ref} finishes` : `Parked · ${wakesLabel(row.snoozed_until!, now)}`;
  return (
    <View style={[styles.handoffNote, { borderColor: parked ? Theme.yellow : Theme.borderLight }]}>
      <Text style={[styles.handoffLabel, { color: parked ? Theme.yellow : Theme.textMuted }]}>{label}</Text>
      {on && parked && on.title ? <Text style={styles.muted} numberOfLines={1}>{on.title}</Text> : null}
      {row.park_note ? <Text style={styles.context} selectable>{row.park_note}</Text> : null}
    </View>
  );
}

// Park: a note on what it waits for, then a time, a picked day, or a task, plan or decision to wait on.
function ParkPanel({ decisionId, onDone }: { decisionId: string; onDone: () => void }) {
  const Theme = useTheme();
  const [note, setNote] = useState('');
  const [query, setQuery] = useState<string | null>(null);
  const snoozeDecision = useInboxStore((s) => s.snoozeDecision);
  const found = useParkCandidates(query ?? '', decisionId);
  const park = (until: number | null, on?: ParkedOn) => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    snoozeDecision(decisionId, until, { ...(note.trim() ? { note } : {}), ...(on ? { on } : {}) });
    onDone();
  };
  return (
    <View style={styles.other}>
      <TextInput
        style={[styles.input, styles.otherInput]}
        value={note}
        onChangeText={setNote}
        placeholder="Waiting for… (optional)"
        placeholderTextColor={Theme.inputPlaceholder}
        maxLength={200}
      />
      <View style={styles.people}>
        {snoozeChoices(Date.now()).map((c) => (
          <TouchableOpacity key={c.key} onPress={() => park(c.until)} style={styles.person}>
            <Text style={styles.personText}>{c.label}</Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity onPress={() => appPickDate('Park until', (until) => park(until))} style={styles.person}>
          <Text style={styles.personText}>Pick date…</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => setQuery(query === null ? '' : null)} style={[styles.person, query !== null && { borderColor: Theme.blue }]}>
          <Text style={[styles.personText, query !== null && { color: Theme.blue }]}>Until done…</Text>
        </TouchableOpacity>
      </View>
      {query !== null ? (
        <>
          <TextInput
            style={styles.input}
            value={query}
            onChangeText={setQuery}
            placeholder="ct-12, pl-3, sd-40 or words"
            placeholderTextColor={Theme.inputPlaceholder}
            autoFocus
            autoCapitalize="none"
          />
          {found.map((c) => (
            <TouchableOpacity key={c.ref} onPress={() => park(null, parkedOnOf(c))} style={styles.parkOn}>
              <Text style={styles.muted}>{c.ref}</Text>
              <Text style={styles.personText} numberOfLines={1}>{c.title}</Text>
            </TouchableOpacity>
          ))}
        </>
      ) : null}
    </View>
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
    return m?.name ?? m?.display_name ?? m?.email ?? null;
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
  const nameOf = (id: string) => { const m = (members ?? []).find((u: any) => String(u._id) === id); return m?.name ?? m?.display_name ?? m?.email ?? 'a teammate'; };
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
                <Text style={[styles.personText, picked && { color: Theme.blue }]}>{m.name ?? m.display_name ?? m.email}</Text>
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
  steps: { flexDirection: 'row', gap: 16 },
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
  personText: { fontSize: 14, color: Theme.text, flexShrink: 1 },
  parkOn: { flexDirection: 'row', gap: Spacing.sm, alignItems: 'center', paddingVertical: 6 },
}));
