// A `cast decide` drawn where it is named: alone on its line (`sd-N`), or
// docked above the composer of the session that asked it while it waits. The
// web draws the same card in both places (DecisionCompactCard,
// SessionDecisionCard): the question, who is asking, the reasoning, the
// report, and the answers right there, or the answer once it is settled.
// Answering is the store's answerDecision, so the card flips the moment it
// is pressed and the asking session wakes with the answer.
import { RUN_OPTION, SKIP_OPTION, approveNeedsPresence, fallbackLine } from '@codecast/shared/contracts/commandRun';
import { approvalButtonLabel } from '@codecast/shared/contracts/assistant';
import { useCallback, useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import Feather from '@expo/vector-icons/Feather';
import { Text, TextInput } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { QueueChip, askingSessionLine } from '@/components/decisions/QueueMeta';
import { UntilNote } from '@/components/decisions/UntilNote';
import { AnswerControls, appAnswerLook } from '@/components/decisions/AnswerControls';
import { DesignHead, DesignStage, DesignStrip } from '@/components/decisions/DesignStage';
import { isDesignCard } from '@codecast/shared/contracts/designCard';
import { chosenOptions } from '@codecast/web/lib/decisionLinks';
import { PageEmbed } from '@/components/PageEmbed';
import { decisionWords } from '@codecast/shared/contracts/changeCard';
import { confirmPresence } from '@/lib/presence';
import { useInboxStore, type DecisionAnswerInput, type SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { decisionQueueItems } from '@codecast/web/lib/decisionQueue';
import { useDecisionDraft } from '@codecast/web/hooks/useDecisionDraft';
import { useSyncDecisionDetail, useDecisionDetail } from '@codecast/web/hooks/useSyncDecisionDetail';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { heldForWords, isOwnWordsTalk, leadingBox, pickWithWords, reviseAnswer, takesReviseNote, type AnswerDraft } from '@codecast/web/lib/decisionAnswer';
import { useOpenSessionAfterTalk } from '@/hooks/useOpenSessionAfterTalk';
import { answerWords, unconfirmedWords } from '@codecast/shared/contracts/decisionForm';
import { CHECKING_LABEL, checkingNote, isCheckingDecision, takesAnswerFrom, UNPASSED_LABEL, unpassedNote } from '@codecast/shared/contracts/decisionChecking';
import { appAlert } from '@/lib/popups';
import { PLAN_OPEN_OPTIONS, planOfDecision, planPressRoute } from '@/lib/planReviewRoute';


/** An answered decision in words, with the fields nobody is known to have chosen named under it. */
export const answeredWords = (row: SessionDecisionItem): string => [`Answered: ${answerWords(row) ?? ''}`, unconfirmedWords(row)].filter(Boolean).join('\n');

/** How a decision that is not open for an answer reads (settled, or still with its readers), or null while it waits.
 *  `forMe`: the viewer is one of the people it asks, who answer it while its readers hold it (takesAnswerFrom). */
function settledOf(row: SessionDecisionItem, forMe = false): string | null {
  return row.status === 'answered' ? answeredWords(row)
    : row.status === 'withdrawn' ? 'Withdrawn by the agent'
    : row.status === 'dismissed' ? 'Dismissed'
    : isCheckingDecision(row) && !forMe ? `${CHECKING_LABEL}. ${checkingNote(row, false)}`
    : null;
}

/** Whether the viewer may answer this row now: a waiting card, or one still with its readers that asks them. The people
 *  it asks come from its detail when the page has it, else the row. */
export function openToViewer(row: SessionDecisionItem | undefined, askedIds: string[] | undefined, meId: string): boolean {
  return !!row && takesAnswerFrom({ ...row, asked_user_ids: askedIds ?? row.asked_user_ids }, meId);
}


/**
 * The answer press for one decision: approving a passkey secret's read
 * takes a passkey first (lib/presence), one confirmation at a time; then the store's
 * answer (which adopts a row read by id from outside the viewer's queue).
 * `after` runs once the answer is in.
 */
export function useDecisionAnswer(source: (Parameters<typeof approveNeedsPresence>[0] & { plan_review?: { plan_id: string } | null }) | undefined, decisionId: string, after?: (input: DecisionAnswerInput) => void) {
  const confirming = useRef(false);
  const router = useRouter();
  const planId = planOfDecision(source);
  return useCallback(async (input: DecisionAnswerInput) => {
    // A plan's review card is answered on the plan's page, never by the generic answer, which the server refuses.
    const route = planPressRoute(planId, input as { index?: number }, useInboxStore.getState().plans as never);
    if (route) {
      router.push(route as never);
      return;
    }
    if (source && 'index' in input && input.index !== undefined && approveNeedsPresence(source, input.index)) {
      if (confirming.current) return;
      confirming.current = true;
      try {
        const presence = await confirmPresence('approve', decisionId);
        if (!presence) return;
        input = { ...input, presence };
      } catch (e) {
        appAlert('Passkey', (e as Error).message);
        return;
      } finally {
        confirming.current = false;
      }
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    useInboxStore.getState().answerDecision(decisionId, input);
    after?.(input);
  }, [source, decisionId, after, planId, router]);
}

/** The decision a reference names, from the store first, then its detail feed, with everything it says about itself
 *  (its context and its attached document, decisionWords). */
function useDecisionRow(ref: string): { row: SessionDecisionItem | undefined; words: string; forMe: boolean } {
  useSyncDecisionDetail(ref);
  const detail = useDecisionDetail(ref);
  const row = useInboxStore((s) => s.sessionDecisions[ref] ?? Object.values(s.sessionDecisions).find((d) => d.short_id === ref)) ?? detail?.decision;
  const meId = useInboxStore((s) => String(s.currentUser?._id ?? ''));
  const askedIds = detail?.asked_users.length ? detail.asked_users.map((u) => u._id) : undefined;
  return { row, words: decisionWords(row?.context_md, detail?.doc?.content), forMe: openToViewer(row, askedIds, meId) };
}

/** `question`: what the screen that shows it already knows it asks, drawn until the card itself is read. */
export function DecisionCard({ decisionRef, docked = false, question }: { decisionRef: string; docked?: boolean; question?: string | null }) {
  const Theme = useTheme();
  const router = useRouter();
  const now = useCoarseNow(60_000);
  const { row, words, forMe } = useDecisionRow(decisionRef);
  const session = useInboxStore((s) => (row ? s.sessions[row.conversation_id] : undefined));
  const item = row && forMe ? decisionQueueItems({ [row._id]: row }, session ? { [row.conversation_id]: session } : {}, () => true)[0] : undefined;
  const decisionId = row?._id ?? decisionRef;
  const [draft, patchDraft] = useDecisionDraft<AnswerDraft>(decisionId);
  const openAfterTalk = useOpenSessionAfterTalk('push');
  const answer = useDecisionAnswer(row, decisionId, (input) => {
    if (row && isOwnWordsTalk(row, input)) openAfterTalk(row.conversation_id);
  });
  const look = appAnswerLook(Theme);
  const fade = docked ? Theme.bgAlt : Theme.card;

  if (!row) {
    return (
      <View style={styles.card}>
        {question ? <Text style={styles.question}>{question}</Text> : null}
        <ActivityIndicator size="small" color={Theme.textMuted} style={{ alignSelf: 'flex-start' }} accessibilityLabel={question ? 'Loading' : 'Loading a decision'} testID="decision-loading" />
      </View>
    );
  }

  const open = () => router.push(`/decisions/${row._id}` as never);
  const options = planOfDecision(row) ? PLAN_OPEN_OPTIONS : row.options ?? [];
  // Docked above the composer, the card keeps the transcript in view: the
  // question and one-line answers; the reasoning and every other kind of
  // answer are a tap away on the decision's screen.
  // A permission ask (`cast decide --run`): the question and Yes / Not now,
  // each one press, as on the web
  // (components/conversation/PermissionAsk), with the terminal line at its foot.
  if (docked && row.run && !settledOf(row, forMe)) {
    const yes = options.findIndex((o) => o.label === RUN_OPTION);
    const no = options.findIndex((o) => o.label === SKIP_OPTION);
    return (
      <View style={[styles.card, styles.docked, styles.permission]} accessibilityLabel={`Permission: ${row.question}`}>
        <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
          <View style={styles.permissionTile}><Feather name="shield" size={16} color={Theme.yellow} /></View>
          <Text style={[styles.question, { flex: 1, marginTop: 4 }]}>{row.question}</Text>
        </View>
        <View style={[styles.compactRow, { paddingLeft: 44 }]}>
          {yes >= 0 ? (
            <Pressable accessibilityRole="button" onPress={() => answer({ index: yes })} style={[styles.compact, styles.permissionYes]}>
              <Text style={[styles.compactText, { color: Theme.bg }]}>{approvalButtonLabel(RUN_OPTION)}</Text>
            </Pressable>
          ) : null}
          {no >= 0 ? (
            <Pressable accessibilityRole="button" onPress={() => answer({ index: no })} style={styles.compact}>
              <Text style={styles.compactText}>{approvalButtonLabel(SKIP_OPTION)}</Text>
            </Pressable>
          ) : null}
        </View>
        <UntilNote row={row} />
        <Text style={styles.fallback} numberOfLines={1} selectable>{fallbackLine(row.run)}</Text>
        {row.run.machine ? <Text style={[styles.fallback, { color: Theme.yellow }]}>on {row.run.machine}</Text> : null}
      </View>
    );
  }
  if (docked && !settledOf(row, forMe)) {
    const single = (row.kind ?? 'single') === 'single';
    // A design card is looked at before it is answered: its pictures, each opening full size, where it is picked.
    const design = isDesignCard(row);
    const inline = single && !design && options.length > 0 && options.length <= 4;
    // The person's own words lead here too (CC-design-5); while they hold words, the options wait (heldForWords).
    // On a run's gate or a change card the box is its Revise note, and one without Revise has none (leadingBox).
    const box = leadingBox(row);
    const ownWordsBox = box.field === 'otherText';
    const dockText = (box.field ? draft[box.field] : '') ?? '';
    const dockPlaceholder = ownWordsBox ? 'Answer in your own words' : 'What should change? This goes back as Revise.';
    const sendDock = () => { const input = ownWordsBox ? (dockText.trim() ? { text: dockText.trim() } : null) : reviseAnswer(box.revise, dockText); if (input) answer(input); };
    return (
      <View style={[styles.card, styles.docked]} accessibilityLabel={`Decision: ${row.question}`}>
        <Pressable onPress={open} accessibilityRole="button" accessibilityHint="Opens the decision">
          {item ? <QueueChip item={item} now={now} /> : null}
          <Text style={styles.question} numberOfLines={3}>{row.question}</Text>
        </Pressable>
        {design ? <DesignStrip decision={row} decisionId={decisionId} pick={single ? { onPick: (i) => answer(pickWithWords(options[i], i, dockText)), held: (i) => heldForWords(!!dockText.trim(), options[i], row) } : undefined} /> : null}
        <UntilNote row={row} />
        {box.field && !planOfDecision(row) ? (
          <View style={styles.dockWords}>
            <TextInput
              style={[styles.input, { flex: 1 }]}
              value={dockText}
              onChangeText={(t) => patchDraft({ [box.field!]: t })}
              placeholder={dockPlaceholder}
              accessibilityLabel={dockPlaceholder}
              placeholderTextColor={Theme.inputPlaceholder}
              multiline
            />
            {dockText.trim() ? (
              <Pressable accessibilityRole="button" onPress={sendDock} style={[styles.compact, styles.dockSend]}>
                <Text style={styles.compactText}>Send</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        <View style={styles.compactRow}>
          {inline ? options.map((o, i) => (
            <Pressable
              key={`${i}-${o.label}`}
              accessibilityRole="button"
              accessibilityHint={heldForWords(!!dockText.trim(), o) ?? o.description}
              disabled={!!heldForWords(!!dockText.trim(), o)}
              accessibilityState={{ disabled: !!heldForWords(!!dockText.trim(), o) }}
              // Revise sends the words in the box as the builder's note, or opens the decision to write one.
              onPress={() => { if (!takesReviseNote(o)) answer({ index: i }); else { const input = reviseAnswer(i, dockText); if (input) answer(input); else open(); } }}
              style={[styles.compact, i === (row.blocking ? -1 : row.default_option) && { borderColor: Theme.text }, !!heldForWords(!!dockText.trim(), o) && styles.held]}
            >
              {approveNeedsPresence(row, i) ? <Feather name="lock" size={11} color={Theme.textMuted} /> : null}
              <Text style={styles.compactText} numberOfLines={1}>{o.label}</Text>
            </Pressable>
          )) : (
            <Pressable accessibilityRole="button" onPress={open} style={styles.compact}>
              <Text style={styles.compactText}>{design ? 'Look and pick ›' : 'Answer ›'}</Text>
            </Pressable>
          )}
        </View>
        <View style={styles.footer}>
          <Pressable onPress={() => answer({ dismiss: true })} hitSlop={8}>
            <Text style={styles.footerText}>Dismiss</Text>
          </Pressable>
          <Pressable onPress={open} hitSlop={8}>
            <Text style={styles.footerText}>{words || row.report_slug ? 'Why ›' : 'More ›'}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  const kind = row.kind ?? 'single';
  const settled = settledOf(row, forMe);
  const controls = (
    <AnswerControls
      decisionId={decisionId}
      decision={{ options, form: row.form, kind, workflow_run_id: row.workflow_run_id, card: row.card, today_shots: row.today_shots }}
      onAnswer={answer}
      look={look}
      proceedingWith={row.blocking ? undefined : row.default_option}
      guarded={(i) => approveNeedsPresence(row, i)}
      ownWords={!planOfDecision(row)}
    />
  );
  // A design card leads with its question, its pictures and their answers; who asked and the rest follow.
  const design = isDesignCard(row);

  return (
    <View style={[styles.card, docked && styles.docked]} accessibilityLabel={`Decision: ${row.question}`}>
      {design ? (
        <>
          <DesignHead words={words && !row.report_slug ? <MarkdownContent text={words} baseStyle={styles.context} /> : null}>
            <Text style={styles.question} onPress={open} accessibilityRole="button">{row.question}</Text>
          </DesignHead>
          {settled ? <DesignStage decision={row} decisionId={decisionId} chosen={row.status === 'answered' ? chosenOptions(row) : undefined} /> : controls}
        </>
      ) : null}
      <Pressable onPress={open} accessibilityRole="button" accessibilityHint="Opens the decision">
        {item ? <QueueChip item={item} now={now} /> : null}
        {design ? null : <Text style={styles.question}>{row.question}</Text>}
        {item && askingSessionLine(item) && !docked ? <Text style={styles.session} numberOfLines={1}>{askingSessionLine(item)}</Text> : null}
      </Pressable>
      {settled ? (
        <View style={styles.settled}>
          <Feather name={row.status === 'answered' ? 'check' : isCheckingDecision(row) ? 'clock' : 'minus'} size={13} color={row.status === 'answered' ? Theme.green : isCheckingDecision(row) ? Theme.blue : Theme.textDim} />
          <Text style={styles.muted}>{settled}</Text>
        </View>
      ) : (
        <>
          {isCheckingDecision(row) ? <Text style={styles.muted}>{`${CHECKING_LABEL}. ${checkingNote(row, true)}`}</Text> : null}
          <UntilNote row={row} />
          {row.unpassed ? <Text style={[styles.muted, { color: Theme.yellow }]}>{`${UNPASSED_LABEL}. ${unpassedNote(row.unpassed)}`}</Text> : null}
          {words && !row.report_slug && !design ? (
            <CollapsibleBody fadeColor={fade} height={docked ? 72 : 110} labels={['Read the whole decision', 'Show less']} toggleColor={Theme.blue}>
              <MarkdownContent text={words} baseStyle={styles.context} />
            </CollapsibleBody>
          ) : null}
          {row.report_slug ? <PageEmbed slug={row.report_slug} decision={row._id} whole words={words ? <MarkdownContent text={words} baseStyle={styles.context} /> : null} /> : null}
          {/* The person's own words lead; the options are shortcuts under them (CC-design-5). */}
          {design ? null : controls}
          <View style={styles.footer}>
            <View />
            <View style={styles.footerRight}>
              <Pressable onPress={() => answer({ dismiss: true })} hitSlop={8}>
                <Text style={styles.footerText}>Dismiss</Text>
              </Pressable>
              <Pressable onPress={open} hitSlop={8}>
                <Text style={styles.footerText}>More ›</Text>
              </Pressable>
            </View>
          </View>
        </>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  card: {
    gap: 8,
    backgroundColor: Theme.card,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    borderLeftWidth: 2,
    borderLeftColor: Theme.yellow,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  docked: { backgroundColor: Theme.bgAlt, borderRadius: 12, marginHorizontal: 8, marginBottom: 6 },
  question: { fontSize: 15, lineHeight: 21, fontWeight: '600', color: Theme.text, marginTop: 2 },
  session: { fontSize: 12, color: Theme.textMuted0, marginTop: 3 },
  context: { fontSize: 13.5, lineHeight: 20, color: Theme.textSecondary },
  muted: { fontSize: 13, color: Theme.textMuted },
  settled: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  input: {
    minHeight: 48,
    fontSize: 14,
    color: Theme.text,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    textAlignVertical: 'top',
  },
  compactRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  dockWords: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  dockSend: { minHeight: 48, justifyContent: 'center' },
  held: { opacity: 0.45 },
  compact: { flexDirection: 'row', alignItems: 'center', gap: 5, maxWidth: '100%', borderWidth: 1, borderColor: Theme.borderLight, backgroundColor: Theme.card, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  compactText: { fontSize: 14, fontWeight: '500', color: Theme.text },
  permission: { borderWidth: 1, borderColor: Theme.yellow + '55', gap: 12 },
  permissionTile: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: Theme.yellow + '22' },
  permissionYes: { backgroundColor: Theme.yellow, borderColor: Theme.yellow },
  fallback: { fontSize: 11, color: Theme.textMuted0, paddingLeft: 44 },
  footer: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 },
  footerRight: { flexDirection: 'row', gap: 18 },
  footerText: { fontSize: 13, color: Theme.textMuted },
}));
