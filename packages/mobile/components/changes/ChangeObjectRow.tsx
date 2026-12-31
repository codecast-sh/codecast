// A change as a row, wherever one is listed or linked: the changes list, and the task, run, pull request, commit and
// deploy it belongs to (docs/architecture/changes.md CH13). What it is, where it stands, then its id and what its code is
// on. The whole row opens the change; until something held says where it stands, the row says nothing of it.
import { memo, useCallback, useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView, useWindowDimensions } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import { vehicleName } from '@codecast/shared/changeLifecycle';
import { changeRefOf, type CodeChangeRow } from '@codecast/shared/contracts/codeChange';
import { useChangeReference } from '@codecast/web/hooks/useChangeReference';
import type { ChangePerson } from '@codecast/web/hooks/useChangePeople';
import type { RepoChange } from '@codecast/web/hooks/useChangesOf';
import { useChangeReach } from '@codecast/web/hooks/useRepoChanges';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { changeTitle, rowTime } from '@codecast/web/lib/changes/listGroups';
import { codeChangeSettledAt } from '@codecast/web/lib/changes/record';
import { changeVehicle, type ChangeReference } from '@codecast/web/lib/changes/reference';
import { VEHICLE_GLYPH } from '@codecast/web/lib/changes/vehicleGlyph';
import { compactAge } from '@codecast/web/lib/threadState';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { WebIcon } from '@/components/marks';
import { PersonFace } from '@/components/owners/OwnerFace';
import { SectionLabel, objectStyles } from '@/components/objects/ObjectParts';
import { useTextSize } from '@/hooks/useTextSize';
import { sizedText } from '@/lib/textSize';
import { listedRoute } from '@/lib/changeRoute';
import { openAppRoute } from '@/lib/links';
import { spoken } from '@/lib/spoken';
import { ChangeNow } from './ChangeNow';

type Vehicle = keyof typeof VEHICLE_GLYPH;

const META = { size: 11.5, line: 16 };

/**
 * What a row is known by, on one line: each fact whole or not there at all. A fact that does not fit wraps past the one
 * line there is, with every one after it, so the list is given most useful first and nothing is cut to "#…".
 */
function Meta({ facts }: { facts: ReadonlyArray<string> }) {
  const size = useTextSize();
  const { fontScale } = useWindowDimensions();
  const height = Math.ceil(sizedText(META.size, META.line, size).lineHeight! * Math.min(fontScale, CHROME_FONT_CAP));
  return (
    <RNView style={[styles.metaRow, { height }]}>
      {facts.map((f, i) => <RNText key={f} maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{i ? ` · ${f}` : f}</RNText>)}
    </RNView>
  );
}

/** The row itself, from what the caller holds. */
function Row({ id, title, vehicle, stands, meta, at, face, route, testID }: { id: string | null; title: string; vehicle: Vehicle; stands: ChangeReference | 'reading' | null; meta: Array<string | null | undefined | false>; /** When it last moved, or ended. */ at: number | null; face?: ChangePerson | null; route: string | null; testID: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const t = useT();
  const now = useCoarseNow(60_000);
  const under = [id === title ? null : id, ...meta].filter(Boolean) as string[];
  const stood = stands && stands !== 'reading' ? stands.lifecycle.now : null;
  const body = (
    <>
      <RNView style={styles.glyph}><WebIcon icon={VEHICLE_GLYPH[vehicle]} size={14} color={Theme.textMuted} /></RNView>
      <RNView style={styles.body}>
        <RNText style={styles.title} numberOfLines={2}>{title}</RNText>
        {stands === 'reading' ? <RNView style={styles.reading} accessible accessibilityLabel={t('Still being read')} testID={`${testID}-reading`} /> : stands ? <ChangeNow at={stands} style={styles.now} testID={`${testID}-now`} /> : null}
        {under.length ? <Meta facts={under} /> : null}
      </RNView>
      {at || face ? (
        <RNView style={styles.side}>
          {at ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.age} testID={`${testID}-age`}>{compactAge(Math.max(0, now - at))}</RNText> : null}
          {face ? <PersonFace name={face.name} image={face.image} size={20} /> : null}
        </RNView>
      ) : null}
      {route ? <FontAwesome name="angle-right" size={14} color={Theme.textDim} /> : null}
    </>
  );
  return route
    ? <TouchableOpacity style={styles.row} onPress={() => openAppRoute(router, route)} activeOpacity={0.6} accessibilityRole="link" accessibilityLabel={spoken(title, stands === 'reading' ? t('Still being read') : stood && t(stood.word), stood?.detail, ...under, at && compactAge(Math.max(0, now - at)), face?.name)} testID={testID}>{body}</TouchableOpacity>
    : <RNView style={styles.row} testID={testID}>{body}</RNView>;
}

const folderOf = (repository: string) => repository.split('/').pop()!;

/** A change of the list. `reading`: where it stands is still being read, so it holds that line's place and claims nothing. */
export const ListedChangeRow = memo(function ListedChangeRow({ change, task, face, showRepository, reading }: { change: RepoChange; task: string | null; face: ChangePerson | null; showRepository: boolean; reading: boolean }) {
  // A landing past the ones the screen asks about is asked for while it is drawn.
  useChangeReach(change.reach_ref);
  const title = changeTitle(change);
  const { vehicle } = change.lifecycle;
  const on = change.refs.branch === title ? null : change.refs.branch ?? (vehicle.kind === 'pass' ? vehicleName(vehicle) : null);
  const meta = [change.refs.pr ? `#${change.refs.pr}` : null, task, showRepository && change.repository ? folderOf(change.repository) : null, change.refs.pr ? null : on];
  return <Row id={change.record?.short_id ?? null} title={title} vehicle={vehicle.kind} stands={reading ? 'reading' : { draws: 'track', lifecycle: change.lifecycle }} meta={meta} at={rowTime(change) || null} face={face} route={listedRoute(change)} testID={`change-row-${change.record?.short_id ?? change.key}`} />;
});

/**
 * A change another screen links to, by `chg-N` or its id. `title`: what that screen already knows it as, for the frame
 * before the change is read. One the server will not show this reader draws nothing.
 */
export function LinkedChangeRow({ changeRef, title, feed = true, onRefused }: { changeRef: string; title?: string | null; feed?: boolean; onRefused?: (ref: string, refused: boolean) => void }) {
  const { change, refused, at } = useChangeReference(changeRef, feed);
  useWatchEffect(() => { onRefused?.(changeRef, refused); }, [changeRef, refused]); // eslint-disable-line react-hooks/exhaustive-deps -- said once each time the answer changes
  const id = change?.short_id ?? changeRefOf(changeRef);
  if (refused || !id) return null;
  const ended = change ? codeChangeSettledAt(change) : null;
  return <Row id={id} title={change?.title ?? title ?? id} vehicle={(change && changeVehicle(change)?.kind) ?? 'branch'} stands={at} meta={[change?.pr_number ? `#${change.pr_number}` : change?.branch]} at={ended} route={`/change/${id}`} testID={`change-row-${id}`} />;
}

/** Rows past these are not read on their own (web RecordRow READ_LIVE): a landed change's record says enough, and an old open one opens. */
const READ_LIVE = 6;

const NONE: ReadonlySet<string> = new Set();

/** The changes something belongs to, as one block in the order given; nothing when there are none. */
export function LinkedChanges({ changes, pending = false }: { changes: ReadonlyArray<Pick<CodeChangeRow, 'short_id'> & { title?: string | null }>; /** One more is named and not read yet: its place is held, so nothing under it moves. */ pending?: boolean }) {
  const t = useT();
  // Each row reads its own; one this reader may not see says so here, and is neither counted nor headed.
  const [refused, setRefused] = useState<ReadonlySet<string>>(NONE);
  const onRefused = useCallback((ref: string, is: boolean) => setRefused((was) => {
    if (was.has(ref) === is) return was;
    const next = new Set(was);
    if (is) next.add(ref); else next.delete(ref);
    return next;
  }), []);
  const seen = changes.filter((c) => !refused.has(c.short_id)).length;
  if (!changes.length && !pending) return null;
  const drawn = seen > 0 || pending;
  // Refused, a row draws nothing and still asks, in the same place, so one that becomes readable comes back.
  return (
    <RNView style={drawn ? objectStyles.section : null} testID={drawn ? 'linked-changes' : undefined}>
      {drawn ? <SectionLabel>{[t('Changes'), seen > 1 && seen].filter(Boolean).join(' · ')}</SectionLabel> : null}
      <RNView style={drawn ? objectStyles.list : null}>
        {changes.map((c, i) => <LinkedChangeRow key={c.short_id} changeRef={c.short_id} title={c.title} feed={i < READ_LIVE} onRefused={onRefused} />)}
        {pending ? <RNView style={styles.row} accessible accessibilityLabel={t('Loading')} accessibilityState={{ busy: true }} testID="change-row-place"><RNView style={styles.reading} /></RNView> : null}
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 56, paddingHorizontal: Spacing.md, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.bgHighlight },
  glyph: { width: 16, alignSelf: 'flex-start', marginTop: 3 },
  body: { flex: 1, minWidth: 0, gap: 3 },
  title: { fontSize: 14.5, lineHeight: 19, fontWeight: '500', color: Theme.text },
  reading: { width: 92, height: 9, borderRadius: 3, marginVertical: 3, backgroundColor: Theme.bgHighlight },
  now: { fontSize: 12.5, fontWeight: '500', fontVariant: ['tabular-nums'] },
  side: { alignSelf: 'flex-start', alignItems: 'flex-end', gap: 6, marginTop: 2 },
  age: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', overflow: 'hidden' },
  meta: { ...codeFont, fontSize: META.size, lineHeight: META.line, color: Theme.textMuted },
}));
