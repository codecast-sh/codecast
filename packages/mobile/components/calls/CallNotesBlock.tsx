// A call's recap on the phone, under its summary: who held the floor, what
// was decided, and the full notes folded below (convex lib/callNotes). A
// topic's or decision's clock scrolls the transcript to the lines it cites.

import { useMemo, useState, type Ref } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { callAnchorHref } from '@codecast/shared/contracts';
import type { CallNotes } from '@codecast/shared/contracts/callNotes';
import { CODECAST_BASE_URL, formatCallTime } from '@codecast/shared/entities';
import { firstName } from '@codecast/web/components/calls/speakers';
import { formatSpanClock, formatTopicText, seqClock, talkShare } from '@codecast/web/components/calls/recapNotesModel';
import { copyToClipboard } from '@/lib/clipboard';
import { showActionSheet } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { Text } from '@/components/Themed';
import { BorderRadius, FontSize, Spacing, themedStyles, useTheme } from '@/constants/Theme';

type Seg = { seq: number; speaker_id: string; speaker_name: string; text: string; t0: number; t1?: number };
const TONES = ['blue', 'cyan', 'green', 'yellow', 'orange', 'magenta', 'violet', 'red'] as const;
const VOICES = ['blue', 'orange', 'violet', 'green', 'magenta', 'cyan'] as const;

export function CallNotesBlock({
  notes,
  status,
  segments,
  onJump,
  callRef,
  focusTopic = null,
  focusRef,
}: {
  notes: CallNotes | null;
  status?: string | null;
  segments: Seg[];
  onJump: (seq: number) => void;
  callRef?: string;
  focusTopic?: number | null;
  /** Set on the topic `focusTopic` names, for the screen to scroll to. */
  focusRef?: Ref<View>;
}) {
  const Theme = useTheme() as Record<string, any>;
  const [open, setOpen] = useState(focusTopic !== null);
  const [openedFor, setOpenedFor] = useState<number | null>(focusTopic);
  if (focusTopic !== null && focusTopic !== openedFor) {
    setOpenedFor(focusTopic);
    setOpen(true);
  }
  const share = useMemo(() => talkShare(segments), [segments]);
  const clock = useMemo(() => seqClock(segments), [segments]);
  const copy = (text: string, said: string) =>
    void copyToClipboard(text).then(() => showNotice(said), () => showNotice("Couldn't copy"));
  const topicMenu = (t: CallNotes['topics'][number], i: number) =>
    showActionSheet(t.title, [
      {
        label: 'Copy section',
        onPress: () => copy(formatTopicText(t, formatSpanClock(clock, t.from, t.to)), 'Section copied'),
      },
      ...(callRef
        ? [
            {
              label: 'Copy link',
              onPress: () => copy(`${CODECAST_BASE_URL}${callAnchorHref(callRef, { kind: 'topic', index: i })}`, 'Link copied'),
            },
          ]
        : []),
    ]);
  // One color per speaker by how much they said, as on the web recap.
  const rank = new Map(share.map((s, i) => [s.id, i]));
  const tint = (id: string) => {
    const i = rank.get(id);
    return i === undefined ? Theme.textMuted : Theme[VOICES[i % VOICES.length]];
  };
  const tone = (i: number) => Theme[TONES[i % TONES.length]];

  const at = (from?: number, to?: number) =>
    from === undefined ? null : (
      <Text style={styles.at} onPress={() => onJump(from)} suppressHighlighting>
        {' '}
        {to !== undefined && to !== from ? `${formatCallTime(clock.start(from))}–${formatCallTime(clock.end(to))}` : formatCallTime(clock.start(from))}
      </Text>
    );

  return (
    <View style={styles.wrap}>
      {share.length > 1 ? (
        <View style={styles.block}>
          <View style={styles.bar}>
            {share.map((s) => (
              <View key={s.id} style={{ flexGrow: s.words, backgroundColor: tint(s.id), opacity: 0.8 }} />
            ))}
          </View>
          <View style={styles.legend}>
            {share.slice(0, 4).map((s) => (
              <Text key={s.id} style={[styles.legendItem, { color: tint(s.id) }]}>
                {firstName(s.name)} <Text style={styles.muted}>{Math.round(s.share * 100)}%</Text>
              </Text>
            ))}
          </View>
        </View>
      ) : null}

      {notes?.decisions.length ? (
        <View style={styles.block}>
          <Text style={styles.label}>DECIDED</Text>
          {notes.decisions.map((d, i) => (
            <View key={i} style={styles.row}>
              <Text style={[styles.mark, { color: Theme.green }]}>✓</Text>
              <Text style={styles.body}>
                {d.text}
                {d.by ? <Text style={styles.muted}> · {d.by}</Text> : null}
                {at(d.at)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {notes ? (
        <View style={styles.block}>
          <TouchableOpacity onPress={() => setOpen((o) => !o)} activeOpacity={0.6} style={styles.fullHead}>
            <Text style={styles.fullTitle}>{open ? '▾' : '▸'} Full notes</Text>
            <Text style={styles.muted}>
              {notes.topics.length} topic{notes.topics.length === 1 ? '' : 's'}{notes.open_questions.length ? ` · ${notes.open_questions.length} open` : ''}
            </Text>
          </TouchableOpacity>
          {open ? (
            <View style={styles.full}>
              <Text style={styles.body}>{notes.overview}</Text>
              {notes.topics.map((t, i) => (
                <TouchableOpacity
                  key={i}
                  ref={focusTopic === i ? focusRef : undefined}
                  activeOpacity={0.85}
                  onLongPress={() => topicMenu(t, i)}
                  style={[styles.topic, { borderLeftColor: tone(i) }, focusTopic === i && styles.topicFocused]}
                >
                  <Text style={styles.topicTitle}>
                    <Text style={{ color: tone(i) }}>{i + 1} </Text>
                    {t.title}
                    {at(t.from, t.to)}
                  </Text>
                  <Text style={styles.body}>{t.gist}</Text>
                  {t.points.map((p, j) => (
                    <View key={j} style={styles.row}>
                      <Text style={[styles.mark, { color: tone(i) }]}>•</Text>
                      <Text style={styles.point}>{p}</Text>
                    </View>
                  ))}
                </TouchableOpacity>
              ))}
              {notes.disagreements.length ? <Text style={styles.label}>WHERE THEY DIFFERED</Text> : null}
              {notes.disagreements.map((d, i) => (
                <View key={i} style={styles.split}>
                  <Text style={styles.topicTitle}>
                    {d.topic}
                    {at(d.at)}
                  </Text>
                  {d.positions.map((p, j) => {
                    const id = segments.find((s) => firstName(s.speaker_name).toLowerCase() === firstName(p.who).toLowerCase())?.speaker_id;
                    const c = id ? tint(id) : Theme.textMuted;
                    return (
                      <View key={j} style={[styles.side, { borderLeftColor: c }]}>
                        <Text style={[styles.sideWho, { color: c }]}>{p.who}</Text>
                        <Text style={styles.point}>{p.view}</Text>
                      </View>
                    );
                  })}
                </View>
              ))}
              {notes.open_questions.length ? <Text style={styles.label}>STILL OPEN</Text> : null}
              {notes.open_questions.map((q, i) => (
                <View key={i} style={styles.row}>
                  <Text style={[styles.mark, { color: Theme.yellow }]}>?</Text>
                  <Text style={styles.body}>
                    {q.text}
                    {q.raised_by ? <Text style={styles.muted}> · {q.raised_by}</Text> : null}
                    {at(q.at)}
                  </Text>
                </View>
              ))}
              {notes.facts.length ? <Text style={styles.label}>BY THE NUMBERS</Text> : null}
              <View style={styles.facts}>
                {notes.facts.map((f, i) => (
                  <TouchableOpacity key={i} style={styles.fact} activeOpacity={0.6} disabled={f.at === undefined} onPress={() => f.at !== undefined && onJump(f.at)}>
                    <Text style={styles.factValue}>{f.value}</Text>
                    <Text style={styles.muted}>{f.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : status === 'pending' ? (
        <Text style={styles.muted}>Writing the full notes…</Text>
      ) : null}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  wrap: { gap: Spacing.lg },
  block: { gap: Spacing.sm },
  label: { fontSize: FontSize.xs, color: Theme.textMuted0, letterSpacing: 1, marginTop: Spacing.sm },
  bar: { flexDirection: 'row', height: 8, borderRadius: 4, overflow: 'hidden', gap: 2 },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.md },
  legendItem: { fontSize: FontSize.sm },
  muted: { fontSize: FontSize.sm, color: Theme.textMuted },
  row: { flexDirection: 'row', gap: Spacing.sm },
  mark: { fontSize: FontSize.md, lineHeight: 22, width: 12 },
  body: { flex: 1, fontSize: FontSize.md, color: Theme.text, lineHeight: 22 },
  point: { flex: 1, fontSize: FontSize.sm, color: Theme.textMuted, lineHeight: 19 },
  at: { fontSize: FontSize.sm, color: Theme.blue, fontVariant: ['tabular-nums'] },
  fullHead: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.sm, paddingVertical: Spacing.xs },
  fullTitle: { fontSize: FontSize.md, fontWeight: '600', color: Theme.violet },
  full: { gap: Spacing.md },
  topic: { borderLeftWidth: 3, paddingLeft: Spacing.md, gap: Spacing.xs },
  topicFocused: { backgroundColor: Theme.bgHighlight, borderRadius: BorderRadius.sm, paddingVertical: Spacing.xs, paddingRight: Spacing.sm },
  topicTitle: { fontSize: FontSize.md, fontWeight: '600', color: Theme.text },
  split: { gap: Spacing.xs },
  side: { borderLeftWidth: 3, paddingLeft: Spacing.sm, paddingVertical: 2, gap: 2 },
  sideWho: { fontSize: FontSize.sm, fontWeight: '600' },
  facts: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  fact: {
    minWidth: '46%',
    flexGrow: 1,
    padding: Spacing.sm,
    borderRadius: BorderRadius.md,
    backgroundColor: Theme.bgInset,
    gap: 2,
  },
  factValue: { fontSize: FontSize.md, fontWeight: '600', color: Theme.text },
}));
