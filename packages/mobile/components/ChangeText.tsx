// A change on the phone (docs/architecture/changes.md CH3-CH4), drawn as text so
// it wraps with the line it sits in: the web chip's five bars and glyph, after a
// pull request's or commit's pill name, and a branch named in a message as its
// whole chip when a checkout, a pull request or a deploy queue knows it. The
// rule and the words are the web's (lib/changes/lifecycle).
import React from 'react';
import { StyleSheet, View as RNView } from 'react-native';
import Svg, { Rect } from 'react-native-svg';
import { useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import { Text as RNText } from '@/components/Themed';
import { WebIcon } from '@/components/marks';
import { codeFont } from '@/constants/fonts';
import { useTheme } from '@/constants/Theme';
import { changeColor } from '@/lib/changeColor';
import { useT } from '@codecast/web/hooks/useI18n';
import { useMentionedChange } from '@codecast/web/hooks/useMentionedChange';
import { useChangeReach, type RepoChange } from '@codecast/web/hooks/useRepoChanges';
import { onlyLanded, type ChangeReference } from '@codecast/web/lib/changes/reference';
import { PR_STATE_GLYPH } from '@codecast/web/lib/prStateGlyph';
import { STAGE_GLYPH } from '@codecast/web/lib/changes/stageGlyph';
import { VEHICLE_GLYPH } from '@codecast/web/lib/changes/vehicleGlyph';
import { vehicleName, type Lifecycle, type StageState } from '@codecast/web/lib/changes/lifecycle';

/** Holds a glyph to the word beside it: a line never breaks between them. */
export const NBSP = '\u00a0';
/** The size a reference's glyph is drawn at in a line of text. */
export const PILL_GLYPH = 12;

// The web track's bar (changes.css chg-pip), in points at the text sizes a change is named in.
const PIP = { width: 7, height: 3, gap: 1.5 };
const TRACK_WIDTH = 5 * PIP.width + 4 * PIP.gap;

/**
 * The five bars as the web draws them: passed solid, the now in its tone (hollow while it waits its turn), skipped as
 * dots, unknown hollow, ahead faint. One drawing, so its bars are of one height and never part at a line's end.
 */
function Track({ lifecycle }: { lifecycle: Lifecycle }) {
  const Theme = useTheme();
  const n = lifecycle.now;
  const live = n.tone === 'green';
  return (
    <Svg width={TRACK_WIDTH} height={PIP.height} viewBox={`0 0 ${TRACK_WIDTH} ${PIP.height}`} testID="change-track">
      {lifecycle.stages.map((s, i) => {
        const x = i * (PIP.width + PIP.gap);
        const isNow = s.id === n.stage;
        if (s.state === 'skipped') return [0, 2.5, 5].map((d) => <Rect key={`${s.id}${d}`} x={x + d} y={0} width={1.5} height={PIP.height} fill={live ? Theme.green : Theme.textDim} opacity={0.5} />);
        if (s.state === 'unknown' || (isNow && s.state === 'waiting')) return <Rect key={s.id} x={x + 0.5} y={0.5} width={PIP.width - 1} height={PIP.height - 1} rx={0.5} fill="none" stroke={isNow ? Theme.textMuted : Theme.textDim} strokeWidth={1} />;
        const color = isNow ? changeColor(Theme, n.tone) : live ? Theme.green : s.state === 'done' ? Theme.textMuted : Theme.textDim;
        return <Rect key={s.id} x={x} y={0} width={PIP.width} height={PIP.height} rx={1} fill={color} opacity={isNow || live ? 1 : s.state === 'done' ? 0.8 : 0.35} />;
      })}
    </Svg>
  );
}

/** The now's state as a glyph, as the web chip draws it (components/changes/ChangeChip NODE). Idle has none. */
export const NOW_GLYPH: Record<StageState, React.ComponentProps<typeof Feather>['name'] | null> = {
  done: 'check',
  active: 'disc',
  waiting: 'clock',
  you: 'user',
  back: 'corner-down-left',
  failed: 'x',
  skipped: 'minus',
  stopped: 'slash',
  unknown: 'help-circle',
  idle: null,
};

/**
 * A change's track and the now's glyph in its tone, one mark in a line of text. The word is the change's to say on its
 * screen, never a label in a line. Where only its end is known (`draws` "end") it is that glyph alone, a merge for one
 * that landed, as the web's ChangeEnd. `leads`: it opens its line; otherwise it holds to the word before it.
 */
export function ChangeWords({ at, leads }: { at: ChangeReference; leads?: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const { lifecycle } = at;
  const n = lifecycle.now;
  const glyph = onlyLanded(at) ? PR_STATE_GLYPH.merged.pr : STAGE_GLYPH[n.state];
  return (
    <RNText accessibilityLabel={[t(n.word), n.detail].filter(Boolean).join(', ')}>
      {leads ? null : NBSP}
      <RNView style={styles.mark}>
        {at.draws === 'track' ? <Track lifecycle={lifecycle} /> : null}
        {glyph ? <WebIcon icon={glyph} size={11} color={changeColor(Theme, n.tone)} strokeWidth={n.state === 'failed' ? 3 : 2.5} /> : null}
      </RNView>
    </RNText>
  );
}

/** A change named in a message, whole: its glyph and name, then its track and state glyph. It opens the change where it has a record, else its pull request. */
function ChangeLine({ lifecycle, label, record, pr, repository }: { lifecycle: Lifecycle; label: string; record: string | null; pr: number | null; repository: string | null }) {
  const Theme = useTheme();
  const router = useRouter();
  const t = useT();
  const [owner, repo] = (repository ?? '').split('/');
  const open = record ? () => router.push(`/change/${record}`) : pr && owner && repo ? () => router.push(`/pr/${owner}/${repo}/${pr}`) : undefined;
  return (
    <RNText onPress={open} accessibilityLabel={`${vehicleName(lifecycle.vehicle)}: ${t(lifecycle.now.word)}`} style={{ color: Theme.text }}>
      <WebIcon icon={VEHICLE_GLYPH[lifecycle.vehicle.kind]} size={PILL_GLYPH} color={Theme.textMuted} />
      {NBSP}
      <RNText style={codeFont}>{label}</RNText>
      <ChangeWords at={{ draws: 'track', lifecycle }} />
    </RNText>
  );
}

function KnownBranch({ change, label }: { change: RepoChange; label: string }) {
  useChangeReach(change.reach_ref);
  return <ChangeLine lifecycle={change.lifecycle} label={label} record={change.record?.short_id ?? null} pr={change.refs.pr} repository={change.repository} />;
}

/**
 * Inline code in a message: a branch the conversation's repository knows draws as its change, as on the web
 * (components/EntityIdPill EntityAwareCode); anything else stays the code it was written as (`children`).
 */
export function MentionedCode({ value, children }: { value: string; children: React.ReactNode }) {
  // The phone reads no GitHub branch list (ChangesContext BranchFeed), so a name is never looked up on its own here.
  const change = useMentionedChange(value, false);
  if (change && change !== 'unlisted') return <KnownBranch change={change} label={value} />;
  return <>{children}</>;
}

const styles = StyleSheet.create({
  // An inline view stands on the text's baseline; the bars sit in the middle of the lower case.
  mark: { flexDirection: 'row', alignItems: 'center', gap: 3, transform: [{ translateY: 1 }] },
});
