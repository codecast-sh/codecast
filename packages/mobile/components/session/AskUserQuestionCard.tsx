// An agent's AskUserQuestion in the transcript. A lone single-select question
// answers on the tap; several questions, or a multiSelect one, collect picks
// and send once from Submit (lib/askPoll). The wire format is the web's
// (lib/pollPayload), so the daemon drives the terminal menu the same way.
import { useState } from 'react';
import { StyleSheet, ScrollView, View as RNView, Pressable } from 'react-native';
import * as Haptics from 'expo-haptics';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { noteCallSent, useRefusedAfterSend } from '@codecast/web/lib/lateRefusals';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { buildPollPayload, pollCardAnswers, pollClosedLabel, pollKeyForOption, pollDeadline, POLL_TIMED_OUT, type PollSelections } from '@codecast/web/lib/pollPayload';
import { pollAllAnswered, pollNeedsSubmit, tapPollOption } from '@/lib/askPoll';

type ToolCall = { id: string; input: string };
type ToolResult = { content: string; is_error?: boolean; typed_answer?: string };

// Remembers, per tool-call id, the answers the user sent — so the pills stay
// selected (and locked) across re-renders/remounts before the agent's answer
// echoes back. Mirrors web's _askUserSentState.
const _askUserSentState = new Map<string, PollSelections>();

type AskUserQuestionProps = { tool: ToolCall; result?: ToolResult; conversationId?: string };
type AskUserQuestionInput = { questions?: Array<{ question: string; header?: string; detail?: string; options: Array<{ label: string; description?: string; preview?: string }>; multiSelect?: boolean; multi_select?: boolean; isConfirmation?: boolean }>; answers?: Record<string, string>; deniesAt?: number };

export function AskUserQuestionBlock(props: AskUserQuestionProps) {
  let parsedInput: AskUserQuestionInput = {};
  try { parsedInput = JSON.parse(props.tool.input); } catch {}
  // Only a terminal dialog still counting down holds a ticking clock.
  return typeof parsedInput.deniesAt === 'number' && !props.result
    ? <TimedAskUserQuestion {...props} parsedInput={parsedInput} deniesAt={parsedInput.deniesAt} />
    : <AskUserQuestionCard {...props} parsedInput={parsedInput} />;
}

function TimedAskUserQuestion({ deniesAt, ...props }: AskUserQuestionProps & { parsedInput: AskUserQuestionInput; deniesAt: number }) {
  const now = useCoarseNow(1000);
  return <AskUserQuestionCard {...props} deadline={pollDeadline(deniesAt, now)} />;
}

function AskUserQuestionCard({ tool, result, conversationId, parsedInput, deadline }: AskUserQuestionProps & { parsedInput: AskUserQuestionInput; deadline?: ReturnType<typeof pollDeadline> }) {
  const Theme = useTheme();

  const [selections, setSelections] = useState<PollSelections>(() => _askUserSentState.get(tool.id) ?? {});
  const [sentState, setSent] = useState(() => _askUserSentState.has(tool.id));
  // The daemon refused the answer this card sent (it came too late, or another dialog covered the question): open again.
  const refused = useRefusedAfterSend(tool.id);
  const sent = sentState && !refused;

  const questions = (parsedInput.questions || []).map(q => ({ ...q, multiSelect: q.multiSelect ?? q.multi_select }));
  if (questions.length === 0) return null;

  const answers = pollCardAnswers(questions, parsedInput.answers, result);

  // Interactive while the agent is still waiting: no answer yet, a live
  // conversation to send into, and the user hasn't already sent. Several
  // questions or a multiSelect one collect picks and send from Submit
  // (lib/askPoll); a lone single-select question answers on the tap.
  const isConfirmation = questions[0]?.isConfirmation;
  const expired = !!deadline?.expired;
  const isInteractive = !result && !!conversationId && !sent && !expired;
  const closedLabel = expired ? POLL_TIMED_OUT : pollClosedLabel(result, answers);
  const needsSubmit = pollNeedsSubmit(questions);
  const answeredCount = questions.filter((_, i) => (selections[i]?.length ?? 0) > 0).length;
  const allAnswered = pollAllAnswered(questions, selections);

  // Local-first: add the optimistic poll message, then dispatch it through the
  // outbox with that clientId (same two-step the composer uses). This drives
  // the live /poll picker on the daemon to advance the blocked agent.
  const send = (sels: PollSelections, content: string) => {
    if (!conversationId) return;
    noteCallSent(tool.id);
    _askUserSentState.set(tool.id, sels);
    setSelections(sels);
    setSent(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const store = useInboxStore.getState();
    const clientId = store.addOptimisticMessage(conversationId, content);
    store.sendMessageWhenReady(conversationId, content, undefined, clientId);
  };

  const handlePick = (i: number, j: number) => {
    const next = tapPollOption(questions, selections, i, j, tool.id);
    if (next.send) send(next.sels, next.send);
    else setSelections(next.sels);
  };

  return (
    <RNView style={styles.askQuestionBlock}>
      {questions.map((q, i) => {
        const answer = answers[q.question];
        // A multiSelect answer arrives as the chosen labels joined with ", ".
        const answerParts = answer === undefined ? [] : q.multiSelect ? answer.split(', ') : [answer];
        const hasDescriptions = q.options.some(o => o.description) || q.options.some(o => o.preview);
        const isCustom = answer !== undefined && !answerParts.every(p => q.options.some(
          o => o.label === p || o.label.replace(' (Recommended)', '') === p
        ));
        const sels = selections[i] ?? [];
        return (
          <RNView key={i} style={styles.questionItem}>
            {q.header && (
              <RNView style={styles.questionHeaderBadge}>
                <RNText style={styles.questionHeaderText}>{q.header}</RNText>
              </RNView>
            )}
            <RNText style={styles.questionText}>
              {q.question}
              {q.multiSelect && isInteractive && <RNText style={styles.questionMultiHint}>  Select all that apply</RNText>}
            </RNText>
            {!!q.detail && <RNText style={styles.optionDescription}>{q.detail}</RNText>}
            <RNView style={[styles.optionsRow, hasDescriptions && styles.optionsColumn]}>
              {q.options.map((opt, j) => {
                const cleanLabel = opt.label.replace(' (Recommended)', '');
                const picked = sels.some(s => s.key === pollKeyForOption(j, isConfirmation));
                const isSelected = answerParts.some(p => opt.label === p || cleanLabel === p) || (sent && picked);
                // Picked but not sent yet (waiting on Submit): violet, not the sent green.
                const isPicked = isInteractive && picked;
                // The option's `preview` is the ASCII/mockup box the terminal
                // shows — surface it while interactive (read before tapping,
                // one tap submits) and on the chosen option once answered.
                const showPreview = !!opt.preview && (isInteractive || isSelected);
                // Horizontal ScrollView won't hug multiline text height — size
                // the box from the line count so it fits the mockup exactly.
                const previewHeight = showPreview
                  ? Math.min(opt.preview!.split('\n').length * 15 + 18, 240)
                  : 0;
                const previewBox = showPreview ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={[styles.auqPreviewBox, { height: previewHeight }]}
                  >
                    <RNText style={styles.auqPreviewText}>{opt.preview}</RNText>
                  </ScrollView>
                ) : null;
                const pill = (
                  <RNView
                    style={[
                      styles.optionPill,
                      isInteractive && styles.optionPillInteractive,
                      isSelected && styles.optionPillSelected,
                      isPicked && styles.optionPillPicked,
                    ]}
                  >
                    {(isSelected || isPicked) && (
                      <FontAwesome name="check" size={10} color={isPicked ? Theme.violet : Theme.green} style={{ marginRight: 4 }} />
                    )}
                    <RNText style={[
                      styles.optionPillText,
                      isInteractive && styles.optionPillTextInteractive,
                      isSelected && styles.optionPillTextSelected,
                      isPicked && styles.optionPillTextPicked,
                    ]}>
                      {opt.label}
                    </RNText>
                  </RNView>
                );
                const wrapped = isInteractive ? (
                  <Pressable key={j} accessibilityRole="button" onPress={() => handlePick(i, j)} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
                    {opt.description || previewBox ? (
                      <RNView style={styles.optionItem}>
                        {pill}
                        {!!opt.description && <RNText style={styles.optionDescription}>{opt.description}</RNText>}
                        {previewBox}
                      </RNView>
                    ) : pill}
                  </Pressable>
                ) : !opt.description && !previewBox ? (
                  <RNView key={j}>{pill}</RNView>
                ) : (
                  <RNView key={j} style={styles.optionItem}>
                    {pill}
                    {!!opt.description && <RNText style={styles.optionDescription}>{opt.description}</RNText>}
                    {previewBox}
                  </RNView>
                );
                return wrapped;
              })}
              {isCustom && (
                <RNView style={styles.optionPillCustom}>
                  <FontAwesome name="comment-o" size={10} color={Theme.blue} style={{ marginRight: 4 }} />
                  <RNText style={styles.optionPillCustomText}>{answer}</RNText>
                </RNView>
              )}
            </RNView>
          </RNView>
        );
      })}
      {needsSubmit && isInteractive && (
        <Pressable
          accessibilityRole="button"
          onPress={() => send(selections, buildPollPayload(questions, selections, tool.id))}
          disabled={!allAnswered}
          style={[styles.auqSubmit, !allAnswered && styles.auqSubmitDisabled]}
        >
          <RNText style={styles.auqSubmitText}>
            {questions.length > 1 ? `Submit answers ${answeredCount}/${questions.length}` : `Submit ${selections[0]?.length ?? 0} selected`}
          </RNText>
        </Pressable>
      )}
      {closedLabel ? (
        <RNText style={styles.optionDescription}>{closedLabel}</RNText>
      ) : isInteractive && deadline ? (
        <RNText style={[styles.optionDescription, { color: Theme.yellow, fontVariant: ['tabular-nums'] }]}>Auto-denies in {deadline.left}</RNText>
      ) : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  askQuestionBlock: {
    marginVertical: 6,
    paddingLeft: 10,
    borderLeftWidth: 2,
    borderLeftColor: Theme.violet + '60',
  },
  questionItem: {
    marginBottom: 10,
  },
  auqPreviewBox: {
    // flexGrow 0 stops the horizontal ScrollView from stretching to fill the
    // cell (same quirk mdStyles.hScroll works around for tables).
    flexGrow: 0,
    marginTop: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    borderRadius: 6,
    backgroundColor: Theme.bgAlt,
    alignSelf: 'flex-start',
    maxWidth: '100%',
  },
  auqPreviewText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 10,
    lineHeight: 15,
    color: Theme.textSecondary,
    padding: 8,
  },
  questionHeaderBadge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 5,
    paddingVertical: 1,
    backgroundColor: Theme.violet + '20',
    borderRadius: 3,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '30',
    marginBottom: 4,
  },
  questionHeaderText: {
    fontSize: 9,
    fontWeight: '600',
    color: Theme.violet + 'cc',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  questionText: {
    fontSize: 12,
    color: Theme.textMuted,
    marginBottom: 6,
  },
  optionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
  },
  optionsColumn: {
    flexDirection: 'column',
    flexWrap: 'nowrap',
    alignItems: 'flex-start',
  },
  optionItem: {
    alignItems: 'flex-start',
  },
  optionDescription: {
    fontSize: 11,
    color: Theme.textDim,
    marginTop: 2,
    marginLeft: 2,
    marginBottom: 2,
  },
  optionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight + '60',
  },
  optionPillInteractive: {
    backgroundColor: Theme.violet + '15',
    borderColor: Theme.violet + '50',
  },
  optionPillSelected: {
    backgroundColor: Theme.green + '20',
    borderColor: Theme.green + '60',
  },
  optionPillText: {
    fontSize: 12,
    color: Theme.textDim,
  },
  optionPillTextInteractive: {
    color: Theme.violet,
  },
  optionPillTextSelected: {
    color: Theme.green,
    fontWeight: '500',
  },
  optionPillPicked: {
    backgroundColor: Theme.violet + '35',
    borderColor: Theme.violet,
  },
  optionPillTextPicked: {
    fontWeight: '500',
  },
  questionMultiHint: {
    fontSize: 10,
    color: Theme.textDim,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  auqSubmit: {
    alignSelf: 'flex-start',
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 16,
    borderRadius: 999,
    backgroundColor: Theme.violet,
    marginBottom: 6,
  },
  auqSubmitDisabled: {
    opacity: 0.4,
  },
  auqSubmitText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#fff',
  },
  optionPillCustom: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: Theme.blue + '20',
    borderColor: Theme.blue + '60',
  },
  optionPillCustomText: {
    fontSize: 12,
    color: Theme.blue,
  },
}));
