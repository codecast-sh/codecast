// A `cast …` command an agent ran, drawn as what it did rather than as a shell
// line: a message sent to another session, a decision put to the person, the
// pinned thread state, a task created, a comment and its text. The command is
// parsed by web's castCommand (one grammar for both apps); a tap on the row
// shows the raw command and what it printed.
import React, { useMemo, useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { AnsiText } from '@/components/CodeText';
import { codeFont } from '@/constants/fonts';
import { EntityPill } from '@/components/EntityPill';
import { CollapsibleBody, blendOver } from '@/components/CollapsibleBody';
import {
  castCommandCount,
  extractCastBodyParts,
  extractChatSendArgs,
  extractDecideArgs,
  extractSendBody,
  extractStateArgs,
  extractVaultArgs,
  normalizeCastCategory,
  textRecipientLabel,
  textSendOf,
  textSendOutcome,
  vaultShortIdIn,
  type ParsedCastCommand,
} from '@codecast/web/components/castCommand';
import { decideOutputId } from '@codecast/web/components/conversation/classify';
import { dryRunLine, flowCommandTarget, pipelineCommandRepo } from '@codecast/web/lib/line/flowCommandOutput';
import { editFromOutput } from '@codecast/web/lib/line/flowEditFence';
import { FlowCard, FlowEditCard, FlowPipelineCard, FlowRunCard } from './FlowCard';
import { stripAnsiCodes } from '@codecast/web/lib/ansi';
import { sendFailureReason, useResendFailedSend } from '@codecast/web/lib/failedSend';
import { THREAD_STATE_STATUS_META } from '@codecast/web/lib/threadState';
import { parseThreadStateStatus } from '@codecast/shared/contracts';

type FeatherName = React.ComponentProps<typeof Feather>['name'];
type Tone = 'yellow' | 'cyan' | 'blue' | 'violet' | 'green' | 'orange' | 'magenta' | 'textDim';

const CATEGORY: Record<string, { icon: FeatherName; tone: Tone }> = {
  task: { icon: 'check-square', tone: 'yellow' },
  plan: { icon: 'map', tone: 'cyan' },
  doc: { icon: 'file-text', tone: 'blue' },
  search: { icon: 'search', tone: 'violet' },
  feed: { icon: 'list', tone: 'green' },
  trigger: { icon: 'zap', tone: 'orange' },
  browser: { icon: 'globe', tone: 'cyan' },
  sim: { icon: 'smartphone', tone: 'cyan' },
  spawn: { icon: 'git-branch', tone: 'violet' },
  fork: { icon: 'git-branch', tone: 'violet' },
  read: { icon: 'book-open', tone: 'violet' },
  state: { icon: 'map-pin', tone: 'cyan' },
  decide: { icon: 'help-circle', tone: 'yellow' },
  flow: { icon: 'shuffle', tone: 'blue' },
  chat: { icon: 'message-circle', tone: 'blue' },
  text: { icon: 'message-circle', tone: 'green' },
  publish: { icon: 'upload-cloud', tone: 'magenta' },
  diff: { icon: 'git-commit', tone: 'magenta' },
  summary: { icon: 'align-left', tone: 'magenta' },
  handoff: { icon: 'repeat', tone: 'magenta' },
  context: { icon: 'compass', tone: 'magenta' },
  vault: { icon: 'lock', tone: 'yellow' },
};

const STATUS_VERBS = new Set(['start', 'done', 'drop', 'pause', 'activate', 'bind', 'unbind']);
const LIST_VERBS = new Set(['ls', 'list']);
// Tasks and plans a command named or made; a list's output names dozens, so
// output is read only for commands that make or change one.
const ENTITY_RE = /\b(?:ct|pl)-[a-z0-9]+\b/gi;
const WRITES_ENTITY = new Set(['create', 'add', 'start', 'done', 'drop', 'update', 'edit', 'comment']);
const SESSION_ID_RE = /^jx[a-z0-9]{5,}$/i;

/** Ids the command named or printed, in order, once each. */
function entityIds(subcommand: string, args: string, output: string): string[] {
  const ids: string[] = [];
  for (const src of WRITES_ENTITY.has(subcommand) ? [args, stripAnsiCodes(output)] : [args]) {
    for (const m of src.matchAll(ENTITY_RE)) {
      const id = m[0].toLowerCase();
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids.slice(0, 4);
}

function firstArgOf(args: string): string {
  const m = args.match(/^"([^"]*)"/) || args.match(/^'([^']*)'/) || args.match(/^(\S+)/);
  return m && m[1] !== '-' ? m[1] : '';
}

export function CastCommandBlock({ callId, conversationId, cast, output, isError, image }: {
  /** The tool call's id: what a failed send's "Resent" is kept under. */
  callId: string;
  /** The session the command ran in: a resent message names it as the writer. */
  conversationId?: string;
  cast: ParsedCastCommand;
  output: string;
  isError?: boolean;
  /** A screenshot the command produced (`cast browser shot`), drawn under the row. */
  image?: React.ReactNode;
}) {
  const Theme = useTheme();
  const [open, setOpen] = useState(false);
  const { category, subcommand, args } = cast;
  const cat = normalizeCastCategory(category);
  const meta = CATEGORY[cat] ?? { icon: 'terminal' as FeatherName, tone: 'textDim' as Tone };
  const color = Theme[meta.tone];
  const body = useMemo(() => extractCastBodyParts(category, subcommand, args), [category, subcommand, args]);
  const vault = cat === 'vault' ? extractVaultArgs(subcommand, args) : null;

  const raw = open && (
    <RNView style={styles.raw}>
      <RNText style={styles.rawCmd}>$ {cast.raw}</RNText>
      {vault?.hidesOutput
        ? <RNText style={styles.rawOut}>Value not shown</RNText>
        : output.trim()
        ? <AnsiText text={output.replace(/\s+$/, '')} style={[styles.rawOut, isError && { color: Theme.red }]} />
        : <RNText style={styles.rawOut}>No output</RNText>}
    </RNView>
  );
  const status = isError ? <RNText style={[styles.small, { color: Theme.red }]}>failed</RNText> : null;

  // `cast flow run|show|validate`: the run it started, live, or the flow itself (flows.md FL6), one the session
  // wrote on stdin included. A dry run started nothing: it draws the flow under one line on what it would run on.
  if (cat === 'flow') {
    const target = flowCommandTarget(subcommand, args, output, !!isError);
    // `edit` draws the edit it made (pipeline.md PL5), `pipeline` the repository's pipeline (PL6).
    const made = subcommand === 'edit' && !isError ? editFromOutput(output) : null;
    const repo = subcommand === 'pipeline' ? pipelineCommandRepo(output, !!isError) : null;
    // One shell command can run several cast commands; the row and its card are the first one's.
    const beside = castCommandCount(cast.raw) - 1;
    const dry = target.dryRun && !made;
    const would = dry ? dryRunLine(output) : null;
    // A refused dry run says why only in its output, so that stays open.
    const refusal = dry && isError && beside <= 0 ? stripAnsiCodes(output).trim() : '';
    return (
      <RNView style={styles.row}>
        <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.head}>
          <Feather name="shuffle" size={12} color={color} />
          <RNText style={[styles.label, { color }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>flow {subcommand}</RNText>
          {target.flow && !made && !repo ? <RNText style={styles.summaryMuted} numberOfLines={1}>{target.flow}{target.dryRun ? ' · dry run' : ''}</RNText> : null}
          {beside > 0 ? <RNText style={styles.summaryMuted} accessibilityLabel={`${beside} more in this call`}>+{beside}</RNText> : null}
          {status}
        </TouchableOpacity>
        {would ? <RNText style={styles.summaryMuted}>{would}</RNText> : null}
        {made ? <FlowEditCard edit={made.edit} diff={made.diff} dryRun={target.dryRun} /> : repo ? <FlowPipelineCard repository={repo} /> : target.runId ? <FlowRunCard runId={target.runId} /> : target.flow && !isError && (subcommand === 'show' || subcommand === 'validate' || target.dryRun) ? <FlowCard slug={target.flow} conversationId={conversationId} /> : null}
        {refusal && !open ? <RNText style={styles.rawOut}>{refusal}</RNText> : null}
        {raw}
      </RNView>
    );
  }

  // `cast send <session> "…"`: the outgoing twin of a received session message.
  if (cat === 'send' && SESSION_ID_RE.test(subcommand)) {
    const sent = extractSendBody(args);
    const accent = Theme.blue;
    return (
      <RNView style={[styles.rail, { borderLeftColor: accent + '99', backgroundColor: accent + '0d' }]}>
        <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.railHead}>
          <Feather name="corner-up-right" size={13} color={accent + 'b3'} />
          <RNText style={[styles.kicker, { color: accent + 'b3' }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>Message to</RNText>
          <EntityPill shortId={subcommand} />
          <RNView style={{ flex: 1 }} />
          {status ?? <RNText style={[styles.small, { color: Theme.green }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>sent</RNText>}
        </TouchableOpacity>
        {isError ? (
          // Why it failed, the whole output a tap away, and the person's Resend
          // when the transcript holds the message as it would have gone out.
          <RNView style={styles.failedLine}>
            <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={{ flex: 1 }}>
              <RNText style={[styles.small, { color: Theme.red }]} numberOfLines={2}>{sendFailureReason(output) || 'Not delivered'}</RNText>
            </TouchableOpacity>
            {sent.kind !== 'dynamic' ? <ResendButton callId={callId} target={subcommand} body={sent.body} output={output} fromConversationId={conversationId} /> : null}
          </RNView>
        ) : null}
        {sent.kind === 'dynamic' ? (
          // The shell filled in the real message ($(…), $VAR, a pipe); the
          // transcript holds only the recipe, so it is shown as typed.
          <RNText style={styles.recipe}>{sent.body}</RNText>
        ) : (
          <CollapsibleBody fadeColor={blendOver(accent + '0d', Theme.bg)}>
            <MarkdownContent text={sent.body} baseStyle={styles.bodyText} isUser={false} />
          </CollapsibleBody>
        )}
        {raw}
      </RNView>
    );
  }

  // `cast text <me|@handle> "…"`: a text from codecast's number, drawn as the
  // text it was, with who got it and whether it went.
  const text = cat === 'text' ? textSendOf(cast) : null;
  if (text) {
    const accent = Theme.green;
    const { state, reason } = textSendOutcome(stripAnsiCodes(output), !!isError);
    return (
      <RNView style={[styles.rail, { borderLeftColor: accent + '99', backgroundColor: accent + '0d' }]}>
        <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.railHead}>
          <Feather name="message-circle" size={13} color={accent + 'b3'} />
          <RNText style={[styles.kicker, { color: accent + 'b3' }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>Text to</RNText>
          <RNText style={styles.summaryText} numberOfLines={1}>{textRecipientLabel(text.to)}</RNText>
          <RNView style={{ flex: 1 }} />
          <RNText style={[styles.small, { color: state === 'refused' ? Theme.red : state === 'sent' ? Theme.green : Theme.textDim }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>
            {state === 'refused' ? 'not sent' : state === 'sent' ? 'sent · reply comes here' : 'sending'}
          </RNText>
        </TouchableOpacity>
        {text.kind === 'dynamic' ? (
          <RNText style={styles.recipe}>{text.body}</RNText>
        ) : (
          <RNView style={[styles.textBubble, { backgroundColor: state === 'refused' ? Theme.bgAlt : accent + '26' }]}>
            <RNText style={[styles.bodyText, state === 'refused' && { color: Theme.textDim }]}>{text.body}</RNText>
          </RNView>
        )}
        {reason ? <RNText style={[styles.small, styles.textReason, { color: Theme.red }]}>{reason}</RNText> : null}
        {raw}
      </RNView>
    );
  }

  // `cast chat reply|send "…"`: the agent's side of a team chat thread.
  const chat = cat === 'chat' ? extractChatSendArgs(subcommand, args) : null;
  if (chat) {
    const accent = Theme.blue;
    return (
      <RNView style={[styles.rail, { borderLeftColor: accent + '99', backgroundColor: accent + '0d' }]}>
        <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.railHead}>
          <Feather name="message-circle" size={13} color={accent + 'b3'} />
          <RNText style={[styles.kicker, { color: accent + 'b3' }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{subcommand === 'reply' ? 'Chat reply' : 'Chat message'}</RNText>
          <RNView style={{ flex: 1 }} />
          {status}
        </TouchableOpacity>
        {chat.kind === 'dynamic'
          ? <RNText style={styles.recipe}>{chat.body}</RNText>
          : !!chat.body && (
            <CollapsibleBody fadeColor={blendOver(accent + '0d', Theme.bg)}>
              <MarkdownContent text={chat.body} baseStyle={styles.bodyText} isUser={false} />
            </CollapsibleBody>
          )}
        {raw}
      </RNView>
    );
  }

  // `cast decide "…"`: the question put to the person, its options, and the
  // decision itself as a pill that opens it (where it is answered).
  const decide = cat === 'decide' ? extractDecideArgs(subcommand, args) : null;
  if (decide && decide.verb !== 'ls') {
    const ref = decide.ref ?? decide.decisionId ?? (output ? decideOutputId(output, decide.verb, decide.question) : null);
    const accent = Theme.yellow;
    const verbLabel = decide.verb === 'ask' ? 'Asked you' : decide.verb === 'edit' ? 'Edited decision' : decide.verb === 'cancel' ? 'Withdrew decision'
      : decide.verb === 'answer' ? 'Answered decision' : decide.verb === 'recommend' ? 'Recommended on' : 'Read decision';
    return (
      <RNView style={[styles.rail, { borderLeftColor: accent + '99', backgroundColor: accent + '0a' }]}>
        <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.railHead}>
          <Feather name="help-circle" size={13} color={accent} />
          <RNText style={[styles.kicker, { color: accent }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{verbLabel}</RNText>
          {!!ref && <EntityPill shortId={ref} type="decision" />}
          <RNView style={{ flex: 1 }} />
          {status}
        </TouchableOpacity>
        {!!decide.question && <RNText style={styles.question}>{decide.question}</RNText>}
        {decide.options.map((o, i) => (
          <RNView key={i} style={styles.option}>
            <RNText style={[styles.optionNum, { color: accent }]}>{i + 1}</RNText>
            <RNView style={{ flex: 1 }}>
              <RNText style={styles.optionLabel}>{o.label}</RNText>
              {!!o.description && <RNText style={styles.optionDesc}>{o.description}</RNText>}
            </RNView>
          </RNView>
        ))}
        {!!decide.context && (
          <CollapsibleBody fadeColor={blendOver(accent + '0a', Theme.bg)} height={96}>
            <MarkdownContent text={decide.context} baseStyle={styles.contextText} isUser={false} />
          </CollapsibleBody>
        )}
        {raw}
      </RNView>
    );
  }

  // `cast state …`: the status chip and the state's first line; the pinned
  // panel already shows the whole text.
  let summary: React.ReactNode = null;
  if (cat === 'state') {
    const verb = subcommand === 'clear' || subcommand === 'show' ? subcommand : null;
    const st = verb ? null : extractStateArgs(subcommand ? `${subcommand} ${args}`.trim() : args);
    const parsed = parseThreadStateStatus(st?.status ?? null);
    const sm = parsed ? THREAD_STATE_STATUS_META[parsed] : null;
    const tone = sm?.color.match(/--sol-(\w+)/)?.[1] as Tone | undefined;
    summary = (
      <>
        {verb && <RNText style={styles.summaryMuted}>{verb}</RNText>}
        {sm && tone && (
          <RNText style={[styles.chip, { color: Theme[tone], borderColor: Theme[tone] + '55', backgroundColor: Theme[tone] + '14' }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{sm.label}</RNText>
        )}
        {!!st?.headline && <RNText style={styles.summaryText} numberOfLines={1}>{st.headline}</RNText>}
      </>
    );
  } else if (vault) {
    // Names only: get/env/otp printed a value, so their output is never read.
    const id = vault.hidesOutput ? null : vaultShortIdIn(stripAnsiCodes(output));
    summary = (
      <>
        {id && <EntityPill shortId={id} type="secret" />}
        {vault.names.length > 0 && <RNText style={[styles.summaryText, codeFont]} numberOfLines={1}>{vault.names.join(', ')}</RNText>}
        {!!vault.command && <RNText style={[styles.summaryMuted, codeFont]} numberOfLines={1}>{vault.command}</RNText>}
      </>
    );
  } else {
    const ids = entityIds(subcommand, args, output);
    const first = firstArgOf(args);
    const isCreate = subcommand === 'create' || subcommand === 'add';
    const lines = output.trim() ? output.trim().split('\n').filter((l) => l.trim()).length : 0;
    summary = (
      <>
        {ids.map((id) => <EntityPill key={id} shortId={id} />)}
        {STATUS_VERBS.has(subcommand) && subcommand !== 'done' && subcommand !== 'drop' && (
          <RNText style={[styles.chip, { color: color, borderColor: color + '55', backgroundColor: color + '14' }]}>{subcommand}</RNText>
        )}
        {!ids.length && first && (isCreate || cat === 'search' || subcommand === 'search') && (
          <RNText style={styles.summaryText} numberOfLines={1}>{cat === 'search' || subcommand === 'search' ? `“${first}”` : first}</RNText>
        )}
        {!ids.length && first && !isCreate && cat !== 'search' && subcommand !== 'search' && (
          <RNText style={[styles.summaryMuted, codeFont]} numberOfLines={1}>{first}</RNText>
        )}
        {LIST_VERBS.has(subcommand) && lines > 0 && <RNText style={styles.summaryMuted}>{lines} items</RNText>}
      </>
    );
  }

  const label = cat === 'read' && SESSION_ID_RE.test(subcommand) ? 'read' : `${cat}${subcommand && !SESSION_ID_RE.test(subcommand) && cat !== 'state' ? ` ${subcommand.replace(/-/g, ' ')}` : ''}`;
  return (
    <RNView style={styles.row}>
      <TouchableOpacity activeOpacity={0.6} onPress={() => setOpen((o) => !o)} style={styles.head}>
        <Feather name={meta.icon} size={12} color={color} />
        <RNText style={[styles.label, { color }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{label}</RNText>
        {cat === 'read' && SESSION_ID_RE.test(subcommand) && <EntityPill shortId={subcommand} />}
        {summary}
        {status}
      </TouchableOpacity>
      {image}
      {body.length > 0 && (
        <RNView style={[styles.bodyRule, { borderLeftColor: color + '40' }]}>
          {body.map((part, i) => (
            <RNView key={i} style={i > 0 ? { marginTop: 6 } : undefined}>
              {!!part.label && <RNText style={styles.partLabel} maxFontSizeMultiplier={CHROME_FONT_CAP}>{part.label}</RNText>}
              <CollapsibleBody fadeColor={Theme.bg} height={96}>
                <MarkdownContent text={part.text} baseStyle={styles.bodyText} isUser />
              </CollapsibleBody>
            </RNView>
          ))}
        </RNView>
      )}
      {raw}
    </RNView>
  );
}

function ResendButton(props: { callId: string; target: string; body: string; output: string; fromConversationId?: string }) {
  const Theme = useTheme();
  const { send, resent } = useResendFailedSend(props);
  if (!send && !resent) return null;
  return (
    <TouchableOpacity activeOpacity={0.6} disabled={resent} onPress={() => send?.()} style={styles.resend} accessibilityRole="button">
      <RNText style={[styles.small, { color: resent ? Theme.green : Theme.text }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{resent ? 'Resent' : 'Resend'}</RNText>
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    paddingVertical: 2,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    paddingVertical: 2,
  },
  label: {
    fontSize: 11,
    fontWeight: '600',
  },
  summaryText: {
    flexShrink: 1,
    fontSize: 11,
    color: Theme.textMuted,
  },
  summaryMuted: {
    flexShrink: 1,
    fontSize: 11,
    color: Theme.textDim,
  },
  small: {
    fontSize: 10,
  },
  chip: {
    fontSize: 9,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  bodyRule: {
    marginTop: 3,
    marginLeft: 4,
    paddingLeft: 9,
    borderLeftWidth: 2,
  },
  partLabel: {
    fontSize: 10,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    color: Theme.textDim,
    marginBottom: 2,
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 19,
    color: Theme.text,
  },
  raw: {
    marginTop: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
    backgroundColor: Theme.bgAlt,
    overflow: 'hidden',
  },
  rawCmd: {
    ...codeFont,
    fontSize: 11,
    lineHeight: 16,
    color: Theme.green,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.border,
  },
  rawOut: {
    ...codeFont,
    fontSize: 11,
    lineHeight: 16,
    color: Theme.textSecondary,
    padding: 8,
  },
  failedLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 6,
  },
  resend: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
  },
  rail: {
    marginVertical: 6,
    borderLeftWidth: 2,
    borderRadius: 4,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  railHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  kicker: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  textBubble: {
    alignSelf: 'flex-start',
    maxWidth: '92%',
    borderRadius: 16,
    borderBottomLeftRadius: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginHorizontal: 12,
    marginBottom: 8,
  },
  textReason: {
    marginHorizontal: 12,
    marginBottom: 8,
  },
  recipe: {
    fontSize: 11,
    lineHeight: 16,
    color: Theme.textSecondary,
  },
  question: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
    color: Theme.text,
    marginBottom: 6,
  },
  option: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 4,
  },
  optionNum: {
    width: 14,
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'right',
  },
  optionLabel: {
    fontSize: 13,
    color: Theme.text,
  },
  optionDesc: {
    fontSize: 12,
    lineHeight: 17,
    color: Theme.textMuted,
  },
  contextText: {
    fontSize: 12,
    lineHeight: 18,
    color: Theme.textSecondary,
  },
}));
