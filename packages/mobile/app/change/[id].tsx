// A code change on the phone (`chg-N`, docs/architecture/changes.md CH12), from its first edit to live: where it stands
// and the one thing it needs, the card that waits on this person, what it does and who wrote it, its five stages, its
// code, and a reply to the session shipping it. Store-fed as the web page is (web hooks/useCodeChanges), so a server
// without these functions, or a reader who may not have them, meets an honest screen. Opened from a public link
// (`?share=<token>`) by someone who may not read it, it shows what the link shows and nothing else (CH14).
import { useMemo, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import { api } from '@codecast/convex/convex/_generated/api';
import type { CodeChangeDecision } from '@codecast/shared/contracts/codeChange';
import { useChangeRun } from '@codecast/web/hooks/useChangeRun';
import { useChangeReader, useCodeChange } from '@codecast/web/hooks/useCodeChanges';
import { useT } from '@codecast/web/hooks/useI18n';
import { useTeamRosterIdentity } from '@codecast/web/hooks/useTeamRoster';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { publicUrl, sharePath } from '@codecast/shared/entities';
import { cardToAnswer, replyTo, seen } from '@codecast/web/lib/changes/page';
import { codeChangeLifecycle, settledCodeChange, type CodeChangeView } from '@codecast/web/lib/changes/record';
import { afterDismissal, askedName, namingHolder } from '@/lib/changeStanding';
import { Text as RNText } from '@/components/Themed';
import { KeyboardRoom } from '@/components/KeyboardRoom';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { ChangeAbout } from '@/components/changes/ChangeAbout';
import { ChangeCode } from '@/components/changes/ChangeCode';
import { ChangeHead } from '@/components/changes/ChangeHead';
import { ChangeFrame } from '@/components/changes/ChangeKind';
import { ChangeReply } from '@/components/changes/ChangeReply';
import { ChangeStages } from '@/components/changes/ChangeStages';
import { Reading } from '@/components/changes/Reading';
import { SharedChange } from '@/components/changes/SharedChange';
import { useChangeMenu } from '@/components/changes/useChangeMenu';
import { EntityKindIcon } from '@/components/marks';
import { DecisionCard } from '@/components/decisions/DecisionCard';
import { DecisionThread } from '@/components/decisions/DecisionThread';
import { ObjectHeader, objectStyles } from '@/components/objects/ObjectParts';

export default function ChangeScreen() {
  const { id, share } = useLocalSearchParams<{ id: string; share?: string }>();
  // A second try is a fresh read: the screen mounts again.
  const [tries, setTries] = useState(0);
  const ref = String(id ?? '').trim().toLowerCase();
  return <ChangeRead key={`${ref}:${tries}`} id={ref} token={typeof share === 'string' && share ? share : null} retry={() => setTries((n) => n + 1)} />;
}

function ChangeRead({ id, token, retry }: { id: string; token: string | null; retry: () => void }) {
  const t = useT();
  const { change: held, ready, refused, error } = useCodeChange(id);
  // With its own read failed, what an earlier one said of a run, a card or a deploy is as old as that read.
  const change = useMemo(() => (held && error ? settledCodeChange(held) : held), [held, error]);
  // The link's own words, asked for only once the change itself is refused.
  const shared = useQueryNoThrow(api.codeChanges.getShared, refused && token ? { share_token: token } : 'skip');
  if (change) return <ChangeBody change={change} live={ready} settled={ready || !!error} retry={retry} />;
  if (shared.data && token) {
    return (
      <>
        {/* The address that opens for whoever this reader sends it to is the link they came by, never the change's own. */}
        <ObjectHeader type={null} link={publicUrl(sharePath('change', token))} title={shared.data.short_id} shareInMenu />
        <SharedChange change={shared.data} />
      </>
    );
  }
  const gone = refused && (!token || shared.data === null);
  const failed = !!error || (refused && !!shared.error);
  return (
    <>
      <ObjectHeader type={null} title={id || t('Change')} />
      {gone ? <Said words={t('No change {id} you can see', { id })} testID="change-refused" />
        : failed ? <Said failed words={t("This change didn't load")} act={{ label: t('Try again'), onPress: retry }} testID="change-error" />
        : <ChangeFrame testID="change-loading"><Reading middle /></ChangeFrame>}
    </>
  );
}

/** What the screen says when it has no change to show, with the way on: its own verb, else the list. */
function Said({ failed, words, act, testID }: { failed?: boolean; words: string; act?: { label: string; onPress: () => void }; testID: string }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const go = act ?? { label: t('All changes'), onPress: () => router.replace('/changes' as never) };
  return (
    <ChangeFrame testID={testID}>
      {failed ? <Feather name="alert-triangle" size={26} color={Theme.textMuted0} /> : <EntityKindIcon type="change" size={26} color={Theme.textMuted0} />}
      <RNText style={styles.centerText}>{words}</RNText>
      <TouchableOpacity onPress={go.onPress} style={styles.retry} accessibilityRole="button" testID={`${testID}-act`}><RNText style={styles.retryText}>{go.label}</RNText></TouchableOpacity>
    </ChangeFrame>
  );
}

/** `live`: its own read stands. Without it the screen keeps what it holds and offers nothing that acts on it. */
function ChangeBody({ change: held, live, settled, retry }: { change: CodeChangeView; live: boolean; settled: boolean; retry: () => void }) {
  const t = useT();
  const raw = useChangeRun(held);
  const viewer = useChangeReader();
  const holder = askedName(held, useTeamRosterIdentity());
  const reader = useMemo(() => ({ ...viewer, holder }), [viewer, holder]);
  const { change, read } = useMemo(() => {
    const after = afterDismissal(held, raw.spoken);
    return { change: after.change, read: { ...raw, spoken: namingHolder(after.spoken, holder) } };
  }, [held, raw, holder]);
  const lifecycle = useMemo(() => codeChangeLifecycle(change, { ...reader, ...read.said }, { spoken: read.spoken }), [change, reader, read.said, read.spoken]);
  const card = lifecycle?.now.action === 'answer' ? cardToAnswer(change, read.ask) : null;
  const to = replyTo(change);
  const menu = useChangeMenu(change, live);
  // Everything beyond the record comes with its own read.
  const whole = change.runs !== undefined;
  let rest: ReactNode;
  if (whole) rest = <>{lifecycle ? <ChangeStages change={change} lifecycle={lifecycle} read={read} reader={reader} /> : null}<ChangeCode change={change} /></>;
  else if (settled) {
    rest = (
      <RNView style={styles.unread} testID="change-rest-unread">
        <RNText style={styles.unreadText}>{t("The rest of this change didn't load")}</RNText>
        <TouchableOpacity onPress={retry} style={styles.retry} accessibilityRole="button" testID="change-rest-retry"><RNText style={styles.retryText}>{t('Try again')}</RNText></TouchableOpacity>
      </RNView>
    );
  } else rest = <Reading />;
  return (
    <>
      <ObjectHeader type="change" shortId={change.short_id} title={change.title} after={menu} shareInMenu />
      <KeyboardRoom style={objectStyles.container}>
        <ScrollView style={objectStyles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" testID={`change-screen-${change.short_id}`}>
          <ChangeHead change={change} lifecycle={lifecycle} read={read} card={card} live={live} />
          {card ? (
            <RNView style={styles.waits} testID="change-waits">
              <DecisionCard decisionRef={card} question={(read.ask?.id === card ? read.ask.question : seen<CodeChangeDecision>(change.decision)?.question) ?? null} />
              <DecisionThread decisionId={card} />
            </RNView>
          ) : null}
          <ChangeAbout change={change} />
          {rest}
        </ScrollView>
        {to ? <ChangeReply to={to} change={change} /> : null}
      </KeyboardRoom>
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  content: { padding: Spacing.lg, paddingBottom: Spacing.xxl },
  waits: { marginTop: Spacing.sm, marginBottom: Spacing.xl },
  unread: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  unreadText: { fontSize: 13.5, color: Theme.textMuted, flexShrink: 1 },
  centerText: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 8, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  retryText: { fontSize: 14, fontWeight: '500', color: Theme.accent },
}));
