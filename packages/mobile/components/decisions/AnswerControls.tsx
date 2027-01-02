// A decision's answer controls on the phone, for every kind (web
// components/decisions/DecisionAnswerControls.tsx): single = tap an option;
// multi = tick options and send; rank = move the options into an order and
// send; form = one input per field and send. With `ownWords`, a single leads
// with an open box for the person's own words (CC-design-5), and that box is
// a Revise option's note: Revise sends what is typed there, or moves into the
// box when it is empty. A gate on a workflow run takes only its options, as on
// the web: free words would reach the run as its gate reply, so its open box
// is its Revise note (sent back as Revise), and a gate without Revise has no
// box. Without `ownWords` (a hosted approval), a Revise opens a note box under
// it and answers with the note once one is typed. The draft lives in the store
// (useDecisionDraft), so a choice survives the screen closing and every
// surface answering the same decision sees the same ticks; the rules that
// turn it into an answer are lib/decisionAnswer's, shared with the web.
//
// A design card (contracts/designCard) is answered from its pictures: the
// stage with each version's row under its picture, then the open box and the
// options that have no picture. A rank or a form keeps its list under them.
//
// The colours come from the caller (AnswerLook), so the decision screen
// draws them in the app's palette and a hosted conversation's approval card
// in its hosted colours (components/hosted).
import { useRef, useState } from 'react';
import { Pressable, StyleSheet, View, type TextInput as RNTextInput, type PressableProps, type StyleProp, type ViewStyle, type LayoutChangeEvent } from 'react-native';
import * as Haptics from 'expo-haptics';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import Feather from '@expo/vector-icons/Feather';
import { Text, TextInput } from '@/components/Themed';
import { Spacing, BorderRadius, type Palette } from '@/constants/Theme';
import { openLink } from '@/lib/links';
import { mixColor } from '@/lib/solColor';
import type { DecisionAnswerInput, SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { useDecisionDraft } from '@codecast/web/hooks/useDecisionDraft';
import { designOptionName, designOptions, isDesignCard } from '@codecast/shared/contracts/designCard';
import { DesignStage } from '@/components/decisions/DesignStage';
import { ANSWER_WORDS, answerView, buildDecisionAnswer, heldForWords, leadingBox, moveInOrder, pickWithWords, reviseAnswer, takesReviseNote, togglePicked, type AnswerDraft } from '@codecast/web/lib/decisionAnswer';

export interface AnswerLook {
  text: string;
  muted: string;
  faint: string;
  surface: string;
  border: string;
  /** A ticked option on a multi. */
  picked: string;
  /** Chosen chips, links and the send button. */
  accent: string;
  onAccent: string;
  danger: string;
  placeholder: string;
  radius: number;
  /** Number each option (1, 2, 3). A ranking always shows its order. */
  numbered?: boolean;
  /** The icon family the surrounding screen draws with. */
  icons?: 'fontawesome' | 'feather';
  /** How a press shows: a fade, or the slight shrink the hosted buttons use. */
  press?: 'fade' | 'shrink';
}

const ICON_NAMES = {
  checked: { fontawesome: 'check', feather: 'check-square' },
  unchecked: { fontawesome: 'square-o', feather: 'square' },
  up: { fontawesome: 'chevron-up', feather: 'chevron-up' },
  down: { fontawesome: 'chevron-down', feather: 'chevron-down' },
  page: { fontawesome: 'external-link', feather: 'external-link' },
  lock: { fontawesome: 'lock', feather: 'lock' },
} as const;

function LookIcon({ look, name, size, color }: { look: AnswerLook; name: keyof typeof ICON_NAMES; size: number; color: string }) {
  return look.icons === 'feather'
    ? <Feather name={ICON_NAMES[name].feather} size={size} color={color} />
    : <FontAwesome name={ICON_NAMES[name].fontawesome} size={size} color={color} />;
}

/** A pressable that shows its press the way the look asks. */
function Press({ look, style, children, ...rest }: Omit<PressableProps, 'style' | 'children'> & { look: AnswerLook; style?: StyleProp<ViewStyle>; children: React.ReactNode }) {
  return (
    <Pressable
      {...rest}
      style={({ pressed }) => [
        style,
        pressed && !rest.disabled && (look.press === 'shrink' ? { transform: [{ scale: 0.97 }] } : { opacity: 0.7 }),
      ]}
    >
      {children}
    </Pressable>
  );
}

/** The app palette's answer look, for the decision screen. */
export function appAnswerLook(t: Palette): AnswerLook {
  return {
    text: t.text,
    muted: t.textMuted,
    faint: t.textMuted0,
    surface: t.card,
    border: t.borderLight,
    picked: t.green,
    accent: t.blue,
    onAccent: '#fff',
    danger: t.red,
    placeholder: t.inputPlaceholder,
    radius: BorderRadius.lg,
  };
}

const pagePath = (slug: string) => `/a/${slug}`;

export function AnswerControls({
  decisionId,
  decision,
  onAnswer,
  look,
  proceedingWith,
  guarded,
  ownWords,
}: {
  decisionId: string;
  decision: Pick<SessionDecisionItem, 'options' | 'form' | 'kind' | 'today_shots'> & { workflow_run_id?: string | null; card?: unknown };
  onAnswer: (input: DecisionAnswerInput) => void;
  look: AnswerLook;
  /** The option a non-blocking ask goes ahead with if nobody answers. */
  proceedingWith?: number;
  /** Options that take a passkey before they answer; they carry a lock. */
  guarded?: (index: number) => boolean;
  /** Lead a single with the person's own-words box, which is also its Revise note (on a run's gate, only its Revise note). */
  ownWords?: boolean;
}) {
  const [draft, patchDraft] = useDecisionDraft<AnswerDraft>(decisionId);
  const [error, setError] = useState<string | null>(null);
  // Set by a press on a form that is not whole yet: its unanswered fields are marked until they are answered.
  const [pressedFor, setPressedFor] = useState<string | null>(null);
  const { options } = decision;
  const kind = decision.kind ?? 'single';
  const view = answerView(decision, draft);
  const setValue = (key: string, v: unknown) => patchDraft((cur) => ({ values: { ...cur.values, [key]: v } }));
  const reviseNote = draft.reviseNote ?? '';
  const sendRevise = (i: number) => { const input = reviseAnswer(i, reviseNote); if (input) onAnswer(input); };
  // The one open box this card leads with: own words, or on a run's gate or a change card only its Revise note (leadingBox).
  const box = ownWords ? leadingBox(decision) : { field: null, revise: -1 };
  const wordsBox = box.field === 'otherText';
  const gateNote = box.field && !wordsBox ? box.revise : -1;
  const otherText = draft.otherText ?? '';
  const boxText = (box.field ? draft[box.field] : '') ?? '';
  // A Revise other than the open box's opens its own note under it; an own-words card has none.
  const pickedRevise = kind === 'single' && !wordsBox ? draft.revising ?? -1 : -1;
  const revising = pickedRevise === gateNote ? -1 : pickedRevise;
  const wordsRef = useRef<RNTextInput>(null);
  // Words in the open box hold the other options until they are sent or cleared; a Revise sends them, and on a design
  // card so does any option (heldForWords).
  const wordsTyped = !!boxText.trim();
  const pressRevise = (i: number) => {
    if (!wordsBox && i !== gateNote) return patchDraft({ revising: revising === i ? -1 : i });
    const input = reviseAnswer(i, boxText);
    if (input) onAnswer(input); else wordsRef.current?.focus();
  };
  const design = isDesignCard(decision);
  const drawn = design && (kind === 'single' || kind === 'multi');
  const designed = drawn ? designOptions(decision) : [];
  // What stands under one design's pictures, as first laid out: a note that grows never shrinks them.
  const [below, setBelow] = useState<{ box?: number; rows?: number }>({});
  const measured = (part: 'box' | 'rows') => (design ? (e: LayoutChangeEvent) => { const { height } = e.nativeEvent.layout; setBelow((was) => (was[part] ? was : { ...was, [part]: height })); } : undefined);
  const shipped = designed.length === 1 ? designed[0]! : -1;
  const hasBox = wordsBox || gateNote >= 0;
  // A design card's box asks what should change, so where it has a Revise its words are that Revise's note.
  const wordsRevise = drawn && wordsBox ? options.findIndex((o) => takesReviseNote(o)) : -1;
  // The rows outside the pictures: every option, or on a design card those with no picture, one design's own answer first.
  const listed = kind === 'rank' ? view.order
    : !drawn ? options.map((_, i) => i)
    : [...(shipped >= 0 ? [shipped] : []), ...options.flatMap((o, i) => (designed.includes(i) || (hasBox && takesReviseNote(o)) ? [] : [i]))];
  const heldOf = (i: number) => (kind === 'single' ? heldForWords(wordsTyped, options[i], decision) : undefined);
  const pressOf = (i: number) => heldOf(i) ? undefined
    : kind === 'single' ? (takesReviseNote(options[i]) ? () => pressRevise(i) : () => onAnswer(pickWithWords(options[i], i, boxText)))
    : kind === 'multi' ? () => { void Haptics.selectionAsync().catch(() => {}); setError(null); patchDraft((cur) => togglePicked(cur, i)); }
    : undefined;
  const boxPlaceholder = drawn && hasBox ? DESIGN_PLACEHOLDER : wordsBox ? WORDS_PLACEHOLDER : GATE_NOTE_PLACEHOLDER;

  const built = buildDecisionAnswer(decision, view);
  const incomplete = !!built && 'missing' in built && built.missing.length > 0;
  const missing = incomplete && pressedFor === decisionId ? built.missing : [];
  const submit = () => {
    if (!built) return;
    if ('input' in built) return onAnswer(built.input);
    setError(built.missing.length ? null : built.error);
    setPressedFor(decisionId);
  };

  const row = (i: number, pos: number) => {
    const o = options[i];
    if (!o) return null;
    const picked = kind === 'multi' && view.picked.includes(i);
    const revise = kind === 'single' && takesReviseNote(o);
    const held = heldOf(i);
    const onPress = pressOf(i);
    // One design to ship or not: its own answer is the filled one.
    const filled = drawn && i === shipped && !picked && !wordsTyped;
    return (
      <View key={i} style={styles.options}>
      <Press
        look={look}
        accessibilityRole={kind === 'multi' ? 'checkbox' : 'button'}
        accessibilityState={kind === 'multi' ? { checked: picked } : held ? { disabled: true } : undefined}
        disabled={!onPress}
        onPress={onPress}
        style={[
          styles.option,
          { borderRadius: look.radius, borderColor: look.border, backgroundColor: look.surface },
          picked && { borderColor: look.picked, backgroundColor: mixColor(look.picked, 8, 'transparent') },
          (revising === i || (revise && wordsTyped)) && { borderColor: look.accent },
          filled && { backgroundColor: look.text, borderColor: look.text },
          !!held && { opacity: 0.45 },
        ]}
      >
        {kind === 'multi' ? (
          look.icons === 'feather' ? (
            <View style={styles.tick}><LookIcon look={look} name={picked ? 'checked' : 'unchecked'} size={19} color={picked ? look.picked : look.faint} /></View>
          ) : (
            <View style={[styles.badge, { borderColor: picked ? look.picked : look.border }]}>
              <LookIcon look={look} name={picked ? 'checked' : 'unchecked'} size={13} color={picked ? look.picked : look.faint} />
            </View>
          )
        ) : kind === 'rank' || look.numbered !== false ? (
          <View style={[styles.badge, { borderColor: look.border }]}>
            <Text style={[styles.badgeText, { color: filled ? look.surface : look.muted }]}>{kind === 'rank' ? pos + 1 : i + 1}</Text>
          </View>
        ) : null}
        <View style={styles.optionBody}>
          <View style={styles.labelRow}>
            <Text style={[styles.optionLabel, { color: filled ? look.surface : look.text }]}>{design ? designOptionName(o) : o.label}</Text>
            {guarded?.(i) ? <LookIcon look={look} name="lock" size={14} color={look.muted} /> : null}
          </View>
          {o.description ? <Text style={[styles.optionDesc, { color: filled ? look.surface : look.muted }]}>{o.description}</Text> : null}
          {proceedingWith === i ? <Text style={[styles.tag, { color: look.faint }]}>{ANSWER_WORDS.proceeding}</Text> : null}
          {held ? <Text style={[styles.tag, { color: look.faint }]}>{held}</Text> : null}
          {o.page_slug && !design ? (
            <Press look={look} accessibilityRole="link" onPress={() => openLink(pagePath(o.page_slug!))} hitSlop={6} style={styles.linkRow}>
              <Text style={[styles.link, { color: look.accent }]}>{ANSWER_WORDS.openPage}</Text>
              <LookIcon look={look} name="page" size={12} color={look.accent} />
            </Press>
          ) : null}
        </View>
        {kind === 'rank' ? (
          <View style={styles.rankBtns}>
            <RankButton look={look} icon="chevron-up" label={`Move ${o.label} up`} disabled={pos === 0} onPress={() => { const n = moveInOrder(view.order, pos, -1); if (n) patchDraft({ order: n }); }} />
            <RankButton look={look} icon="chevron-down" label={`Move ${o.label} down`} disabled={pos === view.order.length - 1} onPress={() => { const n = moveInOrder(view.order, pos, 1); if (n) patchDraft({ order: n }); }} />
          </View>
        ) : null}
      </Press>
      {revising === i ? (
        <View style={styles.field}>
          <TextInput
            style={[styles.input, styles.note, { color: look.text, backgroundColor: look.surface, borderColor: look.border }]}
            value={reviseNote}
            onChangeText={(t) => patchDraft({ reviseNote: t })}
            placeholder={REVISE_PLACEHOLDER}
            placeholderTextColor={look.placeholder}
            accessibilityLabel={REVISE_PLACEHOLDER}
            autoFocus
            multiline
          />
          <AnswerButton look={look} label={REVISE_SEND} disabled={!reviseNote.trim()} onPress={() => sendRevise(i)} />
        </View>
      ) : null}
      </View>
    );
  };

  return (
    <View style={{ gap: Spacing.md }}>
      {design ? (
        <DesignStage
          decision={decision}
          decisionId={decisionId}
          row={designed.length > 1 ? (i) => row(i, i) : undefined}
          below={(below.box ?? 0) + (below.rows ?? 0) + Spacing.md * 2}
          pick={drawn ? { onPick: (i) => pressOf(i)?.(), held: heldOf, toggles: kind === 'multi', picked: (i) => view.picked.includes(i) } : undefined}
        />
      ) : null}
      {wordsBox || gateNote >= 0 ? (
        <View style={styles.field} onLayout={measured('box')}>
          <TextInput
            ref={wordsRef}
            style={[styles.input, styles.words, { color: look.text, backgroundColor: look.surface, borderColor: look.border }]}
            value={boxText}
            onChangeText={(t) => patchDraft({ [box.field!]: t })}
            placeholder={boxPlaceholder}
            placeholderTextColor={look.placeholder}
            accessibilityLabel={boxPlaceholder}
            multiline
          />
          {wordsTyped ? (
            <AnswerButton look={look} label={wordsBox || drawn ? 'Send' : REVISE_SEND} onPress={() => (wordsRevise >= 0 ? pressRevise(wordsRevise) : wordsBox ? onAnswer({ text: otherText.trim() }) : pressRevise(gateNote))} />
          ) : null}
        </View>
      ) : null}
      <View style={styles.options} onLayout={measured('rows')}>
        {listed.map((i, pos) => row(i, pos))}
      </View>

      {kind === 'form' ? (
        <View style={styles.options}>
          {(decision.form?.fields ?? []).map((f) => {
            const miss = missing.includes(f.key);
            return (
            <View key={f.key} style={styles.field}>
              <Text style={[styles.fieldLabel, { color: miss ? look.danger : look.muted }]}>{f.label}</Text>
              {f.type === 'bool' || f.type === 'select' ? (
                <View style={styles.chips}>
                  {(f.type === 'bool' ? [true, false] : f.options ?? []).map((v) => (
                    <Chip key={String(v)} look={look} label={v === true ? ANSWER_WORDS.yes : v === false ? ANSWER_WORDS.no : String(v)} on={view.values[f.key] === v} missing={miss} onPress={() => setValue(f.key, v)} />
                  ))}
                </View>
              ) : (
                <TextInput
                  style={[styles.input, { color: look.text, backgroundColor: look.surface, borderColor: miss ? look.danger : look.border }]}
                  accessibilityLabel={f.label}
                  value={String(view.values[f.key] ?? '')}
                  keyboardType={f.type === 'number' ? 'numeric' : 'default'}
                  onChangeText={(v) => setValue(f.key, v)}
                  placeholderTextColor={look.placeholder}
                />
              )}
            </View>
            );
          })}
        </View>
      ) : null}

      {kind !== 'single' ? <AnswerButton look={look} label={ANSWER_WORDS.send} waiting={incomplete} onPress={submit} /> : null}
      {error ? <Text style={{ fontSize: 13, color: look.danger }}>{error}</Text> : null}
    </View>
  );
}

const WORDS_PLACEHOLDER = 'Answer in your own words';
const DESIGN_PLACEHOLDER = 'What should change?';
const GATE_NOTE_PLACEHOLDER = 'What should change? This goes back as Revise.';
const REVISE_PLACEHOLDER = 'What should the builder change?';
const REVISE_SEND = 'Send back with this note';

/** The filled send button, in the caller's accent. `waiting`: reads as not ready, and a press says what is missing. */
export function AnswerButton({ label, onPress, look, disabled, waiting }: { label: string; onPress: () => void; look: AnswerLook; disabled?: boolean; waiting?: boolean }) {
  return (
    <Press look={look} accessibilityRole="button" accessibilityState={disabled || waiting ? { disabled: true } : undefined} disabled={disabled} style={[styles.primary, { borderRadius: look.radius, backgroundColor: look.accent }, (disabled || waiting) && { opacity: 0.4 }]} onPress={onPress}>
      <Text style={[styles.primaryText, { color: look.onAccent }]}>{label}</Text>
    </Press>
  );
}

function RankButton({ look, icon, label, disabled, onPress }: { look: AnswerLook; icon: 'chevron-up' | 'chevron-down'; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Press look={look} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} disabled={disabled} hitSlop={6} style={[styles.rankBtn, { borderColor: look.border }, disabled && { opacity: 0.3 }]}>
      <LookIcon look={look} name={icon === 'chevron-up' ? 'up' : 'down'} size={look.icons === 'feather' ? 15 : 12} color={look.muted} />
    </Press>
  );
}

function Chip({ look, label, on, missing, onPress }: { look: AnswerLook; label: string; on: boolean; missing?: boolean; onPress: () => void }) {
  return (
    <Press
      look={look}
      accessibilityRole="radio"
      accessibilityState={{ selected: on }}
      onPress={onPress}
      style={[styles.chip, { borderColor: missing ? look.danger : look.border, backgroundColor: look.surface }, on && { borderColor: look.accent, backgroundColor: mixColor(look.accent, 9, 'transparent') }]}
    >
      <Text style={[styles.chipText, { color: on ? look.accent : look.text }]}>{label}</Text>
    </Press>
  );
}

const styles = StyleSheet.create({
  options: { gap: Spacing.sm },
  option: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.md,
    minHeight: 56,
    paddingVertical: 14,
    paddingHorizontal: Spacing.lg,
    borderWidth: 1,
  },
  badge: { width: 24, height: 24, borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginTop: 1 },
  badgeText: { fontSize: 12, fontWeight: '600' },
  optionBody: { flex: 1, gap: 4 },
  labelRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  optionLabel: { flexShrink: 1, fontSize: 16, lineHeight: 22, fontWeight: '600' },
  optionDesc: { fontSize: 13, lineHeight: 19 },
  tag: { fontSize: 11 },
  link: { fontSize: 13 },
  linkRow: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start' },
  tick: { width: 24, alignItems: 'center', marginTop: 1 },
  rankBtns: { gap: 6 },
  rankBtn: { padding: 6, borderRadius: BorderRadius.sm, borderWidth: StyleSheet.hairlineWidth },
  field: { gap: 6 },
  fieldLabel: { fontSize: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  chip: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: BorderRadius.pill, borderWidth: 1 },
  chipText: { fontSize: 14 },
  note: { minHeight: 88, textAlignVertical: 'top' },
  words: { minHeight: 48, textAlignVertical: 'top' },
  input: { fontSize: 15, borderWidth: 1, borderRadius: BorderRadius.md, paddingHorizontal: Spacing.md, paddingVertical: 10 },
  primary: { paddingVertical: 14, alignItems: 'center' },
  primaryText: { fontSize: 15, fontWeight: '600' },
});
