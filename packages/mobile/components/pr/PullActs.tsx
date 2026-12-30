// What a person does to an open pull request from the phone: merge it, approve it, or ask for changes. The rules, the
// methods and the reviews are the web's (web lib/prMerge, reviews.submitPending), and each press opens its review
// first. The pull request's screen and its change's draw these; either says what happened until the row itself moves.
import { useRef, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { useAction } from 'convex/react';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { api } from '@codecast/convex/convex/_generated/api';
import { ChangeReads } from '@codecast/web/components/changes/ChangeReads';
import { useT } from '@codecast/web/hooks/useI18n';
import { useMergeAccess } from '@codecast/web/hooks/useMergeAccess';
import { useMergeCard } from '@codecast/web/hooks/useMergeCard';
import { serverErrorText } from '@codecast/web/lib/errorCause';
import { MERGE_METHODS, mergeReview, mergeStands, type MergeCard, type MergePress as Press, type MergePull } from '@codecast/web/lib/prMerge';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { ActionButton, objectStyles } from '@/components/objects/ObjectParts';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert, appPrompt, showActionSheet, type AlertButton, type SheetItem } from '@/lib/popups';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { openAppRoute } from '@/lib/links';
import { reviewSwitch } from '@/lib/reviewSwitch';

type Answer = { error?: string; branch_deleted?: boolean } | null | undefined;

/** One act at a time, its refusal said in GitHub's own words, and what it did until the row moves on. `way`: where a refusal leads, read as it is said. */
function useAct(refusal: string, way?: () => AlertButton | null) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const t = useT();
  const act = async (go: () => Promise<unknown>, said: string | null) => {
    setBusy(true);
    try {
      const answer = (await go()) as Answer;
      if (answer?.error) {
        const to = way?.();
        if (to) appAlert(refusal, answer.error, [{ text: t('Not now'), style: 'cancel' }, to]);
        else appAlert(refusal, answer.error);
      }
      else setDone(said);
    } catch (e) {
      appAlert(refusal, serverErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, done, act };
}

/** Merge, with how it goes in behind the caret. `held`: what to offer beside the reason when GitHub will not take it. */
export function MergePress({ pr, held }: { pr: MergePull; held?: ReactNode }) {
  const Theme = useTheme();
  const t = useT();
  const merge = useAction(api.prCli.merge);
  const autoMerge = useAction(api.prCli.autoMerge);
  const updateBranch = useAction(api.prCli.updateBranch);
  const method = useInboxStore((s) => s.clientState.ui?.pr_merge_method) ?? 'squash';
  const deleteBranch = useInboxStore((s) => s.clientState.ui?.pr_delete_branch) ?? true;
  const access = useMergeAccess(pr);
  // The card its run asks a person at holds every merge: the review and a refusal both lead there.
  const router = useRouter();
  const { card, reads } = useMergeCard(pr);
  const waits = useRef(card);
  waits.current = card;
  const open = (c: MergeCard) => { const to = mobileRouteForUrl(c.href); if (to) openAppRoute(router, to); };
  const way = (): AlertButton | null => { const c = waits.current; return c && { text: t('Open the card'), onPress: () => open(c) }; };
  const { busy, done, act } = useAct(t('#{number} is not merged', { number: pr.number }), way);
  const side = useAct(t("That didn't go through"), way);
  if (pr.state !== 'open' || pr.draft) return null;
  const stands = mergeStands(pr, access);
  const target = { repository: pr.repository, number: pr.number, expected_head_sha: pr.head_sha };
  const into = { ...target, method, delete_branch: deleteBranch };
  const run: Record<Press, () => void> = {
    merge: () => void act(() => merge(into), t('Merged')),
    bypass: () => void act(() => merge({ ...into, bypass: true }), t('Merged')),
    auto: () => void side.act(() => autoMerge({ ...target, enabled: true, method }), t('Auto-merge is on')),
    update: () => void side.act(() => updateBranch(target), t('Branch updated')),
  };
  const press = (p: Press) => {
    const l = mergeReview(p, pr, { method, deleteBranch, access, card, open });
    // The web draws the branch as a figure over its caption; read out in lines, where it goes is a sentence.
    const into = l.figures.find((f) => f.label === 'lands on');
    const figures = l.figures.filter((f) => f !== into);
    reviewSwitch(into ? { ...l, subject: [l.subject, t('Merges into {branch}', { branch: into.value })].filter(Boolean).join('\n'), shift: null, figures } : l, run[p]);
  };
  const prefs = (ui: Record<string, unknown>) => useInboxStore.getState().updateClientUI(ui as never);
  const options = () => showActionSheet(`#${pr.number}`, [
    ...MERGE_METHODS.map((m): SheetItem => ({ label: t(m.label), detail: t(m.hint), selected: m.key === method, onPress: () => prefs({ pr_merge_method: m.key }) })),
    { label: t('Delete the branch after merging'), detail: pr.head_ref, selected: deleteBranch, onPress: () => prefs({ pr_delete_branch: !deleteBranch }) },
    stands.auto
      // Turning it off is the safe direction: one press.
      ? { label: t('Auto-merge when checks pass'), selected: true, onPress: () => void side.act(() => autoMerge({ ...target, enabled: false }), t('Auto-merge is off')) }
      : { label: t('Auto-merge when checks pass'), onPress: () => press('auto') },
    ...(stands.behind ? [{ label: t('Update the branch'), detail: pr.base_ref, onPress: () => press('update') }] : []),
    ...(stands.canBypass ? [{ label: t('Bypass protection and merge'), destructive: true, onPress: () => press('bypass') }] : []),
  ]);
  const working = busy || side.busy;
  const says = [done ? null : side.done ?? (stands.reason ? t(stands.reason) : null), !done && !side.done && stands.auto ? t('Auto-merge is on') : null].filter(Boolean).join(' · ');
  return (
    <RNView style={styles.block} testID="pull-merge-block">
      <ChangeReads ids={reads} />
      <RNView style={styles.row}>
        <ActionButton icon="code-fork" label={done ?? (working ? t('Working') : t('Merge'))} color={Theme.violet} filled disabled={working || !!done || stands.blocked} busy={working} onPress={() => press('merge')} testID="pull-merge" />
        {done ? null : (
          <TouchableOpacity style={styles.options} onPress={options} disabled={working} hitSlop={6} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={t('Merge options')} testID="pull-merge-options">
            <FontAwesome name="angle-down" size={16} color={Theme.violet} />
          </TouchableOpacity>
        )}
        {stands.blocked && !done ? held : null}
      </RNView>
      {says ? <RNText style={styles.says} accessibilityLiveRegion="polite" testID="pull-merge-says">{says}</RNText> : null}
    </RNView>
  );
}

/** Whether this reader may review it: GitHub takes no approval of one's own pull request. */
export function useCanReview(pr: MergePull): boolean {
  const mine = useInboxStore((s) => (s.currentUser as { github_username?: string } | null)?.github_username);
  return pr.state === 'open' && !(mine && pr.author_github_username && mine.toLowerCase() === pr.author_github_username.toLowerCase());
}

/** Approve, or ask for changes in words. Either is a review on GitHub under the reader's own name. */
export function ReviewPress({ pr }: { pr: MergePull }) {
  const Theme = useTheme();
  const t = useT();
  const submit = useAction(api.reviews.submitPending);
  const { busy, done, act } = useAct(t('The review was not sent'));
  const send = (event: 'APPROVE' | 'REQUEST_CHANGES', body: string | undefined, said: string) =>
    void act(() => submit({ pull_request_id: pr._id as never, event, ...(body ? { body } : {}) }), said);
  const approve = () => reviewSwitch({
    name: t('Approve #{number}', { number: pr.number }),
    subject: pr.title ?? '',
    shift: null,
    figures: [],
    rows: [
      { k: t('Goes out as'), v: t('Your review on GitHub') },
      ...(pr.checks_state === 'failure' ? [{ k: t('Checks'), v: t('Failing'), tone: 'warn' as const }] : []),
      ...(pr.head_sha ? [{ k: t('Head'), v: pr.head_sha.slice(0, 7) }] : []),
    ],
    confirm: t('Approve'),
    keep: t('Not now'),
  }, () => send('APPROVE', undefined, t('Approved')));
  const ask = () => appPrompt(t('Request changes on #{number}', { number: pr.number }), {
    placeholder: t('What should change'),
    confirm: t('Request changes'),
    onSubmit: (words) => send('REQUEST_CHANGES', words.trim(), t('Changes requested')),
  });
  if (done) return <RNView style={objectStyles.verbs}><ActionButton icon="check" label={done} color={Theme.textMuted} disabled busy={false} onPress={() => {}} testID="pull-review-sent" /></RNView>;
  return (
    <RNView style={objectStyles.verbs}>
      <ActionButton icon="check" label={t('Approve')} color={Theme.green} filled disabled={busy} onPress={approve} testID="pull-approve" />
      <ActionButton icon="reply" label={t('Request changes')} color={Theme.orange} disabled={busy} onPress={ask} testID="pull-request-changes" />
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  block: { gap: 6, marginBottom: Spacing.lg },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  options: { width: 36, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.violet + '55' },
  says: { fontSize: 12.5, color: Theme.textMuted },
}));
