// What a change does and who wrote it (docs/architecture/changes.md CH12): its summary, then its sessions and its
// owner. A shared checkout's pass has no one summary: each session's own commit says its part, and its files
// open under it.
import { useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import { isPrivateLink, type CodeChangeWriter, type Judged } from '@codecast/shared/contracts/codeChange';
import { useT } from '@codecast/web/hooks/useI18n';
import { isPass } from '@codecast/web/lib/changes/page';
import { useTeamRosterIdentity, useViewerIdentity } from '@codecast/web/hooks/useTeamRoster';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { objectStyles } from '@/components/objects/ObjectParts';
import { PersonFace } from '@/components/owners/OwnerFace';
import { sessionName } from '@/lib/changeScreen';
import { EditableWords } from './EditableWords';
import { refused } from './refused';

/** A 36pt line in a block of them, touched as 44. */
const SLOP = { top: 4, bottom: 4 };

export function ChangeAbout({ change }: { change: CodeChangeView }) {
  const parts = isPass(change) && !!change.writers?.length;
  return (
    <RNView style={objectStyles.section} testID="change-about">
      {parts ? <RNView style={objectStyles.list}>{change.writers!.map((w, i) => <Part key={i} writer={w} rule={i > 0} />)}</RNView> : <Summary change={change} />}
      <People change={change} pass={parts} />
    </RNView>
  );
}

function Summary({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const t = useT();
  const { summary } = change;
  const label = summary ? t('Edit the summary') : t('Add a summary');
  return (
    <EditableWords value={summary ?? ''} label={label} style={styles.summary} onSave={(next) => { useInboxStore.getState().updateCodeChange(change.short_id, { summary: next }).catch(refused); }} testID="change-summary-edit">
      {(edit) => summary ? (
        <RNView style={styles.summaryRow} testID="change-summary">
          <RNView style={styles.summaryBody}><MarkdownContent text={summary} baseStyle={styles.summary} /></RNView>
          <TouchableOpacity style={styles.edit} onPress={edit} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={label} testID="change-summary-open"><Feather name="edit-2" size={14} color={Theme.textMuted} /></TouchableOpacity>
        </RNView>
      ) : (
        <TouchableOpacity style={styles.add} onPress={edit} hitSlop={SLOP} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={label} testID="change-summary-open">
          <Feather name="edit-2" size={13} color={Theme.textMuted} />
          <RNText style={styles.addText}>{label}</RNText>
        </TouchableOpacity>
      )}
    </EditableWords>
  );
}

/** A session at work has a yellow dot; one that stopped or finished is quiet. */
function StateDot({ state }: { state: CodeChangeWriter['state'] }) {
  const Theme = useTheme();
  const t = useT();
  const at = state === 'working';
  return <RNView style={[styles.dot, { backgroundColor: at ? Theme.yellow : 'transparent', borderColor: at ? Theme.yellow : Theme.textDim }]} accessibilityLabel={at ? t('Working') : undefined} />;
}

/** One session's part of a pass: its commit in its own words, the session, and the files it wrote behind their count. */
function Part({ writer: w, rule }: { writer: Judged<CodeChangeWriter>; rule: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  if (isPrivateLink(w)) return <RNView style={[styles.part, rule && styles.rule]} testID="change-part-private"><Feather name="lock" size={12} color={Theme.textDim} /><RNText style={styles.quiet}>{t('Private session')}</RNText></RNView>;
  const name = sessionName(w) ?? t('a session');
  const files = t('{count, plural, one {# file} other {# files}}', { count: w.path_count });
  return (
    <RNView style={rule && styles.rule} testID="change-part">
      <RNView style={styles.part}>
        <StateDot state={w.state} />
        <TouchableOpacity style={styles.partMain} onPress={() => router.push(`/session/${w.conversation_id}` as never)} activeOpacity={0.6} accessibilityRole="link" testID="change-part-session">
          <RNText style={styles.partTitle} numberOfLines={2}>{w.commit_subject || name}</RNText>
          {w.commit_subject ? <RNText style={styles.quiet} numberOfLines={1}>{name}</RNText> : null}
        </TouchableOpacity>
        {w.path_count ? (
          <TouchableOpacity style={styles.count} onPress={() => setOpen((v) => !v)} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={files} accessibilityState={{ expanded: open }} testID="change-part-files">
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.quiet}>{files}</RNText>
            <FontAwesome name={open ? 'angle-up' : 'angle-down'} size={13} color={Theme.textDim} />
          </TouchableOpacity>
        ) : null}
      </RNView>
      {open ? (
        <RNView style={styles.paths}>
          {w.paths.map((p) => <RNText key={p} style={styles.path}>{p}</RNText>)}
          {w.path_count > w.paths.length ? <RNText style={styles.quiet}>{t('and {count} more', { count: w.path_count - w.paths.length })}</RNText> : null}
        </RNView>
      ) : null}
    </RNView>
  );
}

function Fact({ mark, words, onPress, testID }: { mark?: ReactNode; words: string; onPress?: () => void; testID: string }) {
  const Theme = useTheme();
  const body = <>{mark}<RNText style={[styles.factText, onPress && { color: Theme.blue }]} numberOfLines={1}>{words}</RNText></>;
  return onPress
    ? <TouchableOpacity style={styles.fact} onPress={onPress} hitSlop={SLOP} activeOpacity={0.6} accessibilityRole="link" testID={testID}>{body}</TouchableOpacity>
    : <RNView style={styles.fact} testID={testID}>{body}</RNView>;
}

/** Its sessions (a pass has named them already) and who it is for. */
function People({ change, pass }: { change: CodeChangeView; pass: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const roster = useTeamRosterIdentity();
  const me = useViewerIdentity();
  const by = me && me._id === String(change.user_id) ? me : roster.find((m) => m._id === String(change.user_id));
  const face = by?.image ?? by?.github_avatar_url ?? null;
  const writers = pass ? [] : change.writers ?? [];
  if (!writers.length && !change.owner) return null;
  return (
    <RNView style={styles.facts}>
      {writers.map((w, i) => isPrivateLink(w)
        ? <Fact key={i} mark={<Feather name="lock" size={11} color={Theme.textDim} />} words={t('Private session')} testID="change-writer-private" />
        : <Fact key={i} mark={<StateDot state={w.state} />} words={sessionName(w) ?? t('a session')} onPress={() => router.push(`/session/${w.conversation_id}` as never)} testID="change-writer" />)}
      {change.owner ? <Fact mark={<PersonFace name={change.owner} image={face} size={18} />} words={change.owner} testID="change-owner" /> : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  summaryRow: { flexDirection: 'row', alignItems: 'flex-start' },
  summaryBody: { flex: 1, minWidth: 0 },
  summary: { fontSize: 15, lineHeight: 22, color: Theme.text },
  edit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -Spacing.md, marginTop: -10 },
  add: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36, alignSelf: 'flex-start' },
  addText: { fontSize: 14, color: Theme.textMuted },
  dot: { width: 8, height: 8, borderRadius: 4, borderWidth: 1 },
  part: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingHorizontal: Spacing.md, paddingVertical: 6 },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.bgHighlight },
  partMain: { flex: 1, minWidth: 0, minHeight: 36, justifyContent: 'center', gap: 2 },
  partTitle: { fontSize: 14, lineHeight: 19, color: Theme.text },
  quiet: { fontSize: 12.5, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  count: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  paths: { paddingLeft: Spacing.md + 18, paddingRight: Spacing.md, paddingBottom: Spacing.sm, gap: 4 },
  path: { ...codeFont, fontSize: 12, lineHeight: 17, color: Theme.textMuted },
  facts: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 16 },
  fact: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 36, maxWidth: '100%' },
  factText: { fontSize: 13.5, color: Theme.textMuted, flexShrink: 1, fontVariant: ['tabular-nums'] },
}));
