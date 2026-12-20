// A project's repo link on the phone (docs/architecture/session-projects.md SP7),
// the web About view's twin: "this project is this repo". A new session started in
// a linked repo, on any machine, lands in the project when nothing else places it.
// Per person. A row opens its actions: the one-time move of the repo's earlier
// sessions (confirmed first, with the server's count, which lands on the link row),
// its one-press undo, and Unlink (not while a move can be undone). While a run goes
// the row says how far it is.
// Linking a repo another of your projects holds takes it over. Only the repo key
// leaves the phone, never the remote that was typed. Reads and writes the store.
import { useEffect, useMemo, useState } from 'react';
import { TouchableOpacity } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, useTheme } from '@/constants/Theme';
import { LinkRow, SectionLabel, objectStyles as styles } from '@/components/objects/ObjectParts';
import { appAlert, appPrompt, showActionSheet, type SheetItem } from '@/lib/popups';
import { candidateItems, firstRowAction, linkRowSpec, moveConfirm } from '@/lib/projectRepoLinkView';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useCollectionRows } from '@codecast/web/hooks/useCollectionRows';
import { useNowWhen } from '@codecast/web/hooks/useCoarseNow';
import { wireTargetOf } from '@codecast/web/store/projectRepoLinksSlice';
import { deviceDisplayName } from '@codecast/shared/contracts';
import { normalizeGitRemote } from '@codecast/shared/contracts/gitRemote';
import { repoLinkCandidates, repoLinkRunLive, targetOfLink, type ProjectRepoLinkRow } from '@codecast/shared/contracts/projectRepoLink';

const linkSig = (r: ProjectRepoLinkRow) => `${r.project_id}|${r.repo_key ?? ''}|${r.device_id ?? ''}|${r.folder_path ?? ''}|${r.move_mark ?? ''}|${r.moved_count ?? 0}|${r.move_run ?? ''}|${r.run_at ?? 0}|${r.preview ? `${r.preview.nonce}:${r.preview.count}:${r.preview.done}` : ''}`;

/** A machine's name from the store's roster, falling back to its id. */
function machineNameOf(deviceId: string): string {
  const d = ((useInboxStore.getState().machineRoster ?? []) as Array<{ device_id: string }>).find((x) => x.device_id === deviceId);
  return d ? deviceDisplayName(d as never) : deviceId;
}

export function ProjectRepoLinks({ project }: { project: { _id: string; title: string; status?: string } }) {
  const Theme = useTheme();
  const all = useCollectionRows<ProjectRepoLinkRow>('projectRepoLinks', { sig: linkSig });
  const mine = useMemo(() => all.filter((l) => String(l.project_id) === String(project._id)), [all, project._id]);
  // A run's end is a time, not a data change: the clock wakes the rows when a live run goes dead (RUN_STALE_MS, shared).
  const now = useNowWhen((at) => all.map((l) => (repoLinkRunLive(l, at) ? '1' : '0')).join(''), 15_000);
  const store = useInboxStore.getState;

  const link = (target: NonNullable<ReturnType<typeof targetOfLink>>) => store().setProjectRepoLink(project._id, wireTargetOf(target));

  const typeRemote = () => appPrompt('Link a repo', {
    message: 'A git remote in any spelling. Only the repo it names is kept.',
    placeholder: 'git@github.com:owner/repo.git',
    confirm: 'Link',
    accepts: (text) => !!normalizeGitRemote(text),
    onSubmit: (text) => {
      const key = normalizeGitRemote(text);
      if (key) link({ kind: 'repo', repo_key: key });
    },
  });

  const pickRepo = () => {
    const s = store();
    const candidates = repoLinkCandidates(Object.values(s.sessions) as never[], s.currentUser?._id ? String(s.currentUser._id) : null);
    const titleOf = (id: string) => (s.projects as Record<string, { title?: string }>)[id]?.title;
    const items: SheetItem[] = candidateItems(candidates, all, project._id, titleOf, machineNameOf, Date.now()).map((c) => ({
      label: c.label,
      detail: c.detail ?? undefined,
      onPress: () => link(c.target),
    }));
    items.push({ label: 'Another remote…', onPress: typeRemote });
    showActionSheet('Link a repo', items);
  };

  // The review the person has open: the count that counts is the one the server wrote under this nonce.
  const [review, setReview] = useState<{ linkKey: string; nonce: string; name: string } | null>(null);
  const reviewed = review ? mine.find((l) => l.client_key === review.linkKey || l._id === review.linkKey) : undefined;
  useEffect(() => {
    if (!review || !reviewed?.preview || reviewed.preview.nonce !== review.nonce || !reviewed.preview.done) return;
    setReview(null);
    const target = targetOfLink(reviewed);
    if (!target) return;
    const wire = wireTargetOf(target);
    const c = moveConfirm(reviewed.preview, review.name, project.title);
    if (c.blocked) return appAlert(c.title, c.message);
    appAlert(c.title, c.message, [{ text: 'Cancel', style: 'cancel' }, { text: c.confirm, onPress: () => store().moveSessionsToProjectRepoLink(project._id, wire) }]);
  }, [review, reviewed, project._id, project.title, store]);

  const rowActions = (l: ProjectRepoLinkRow, name: string, spec: { canUndo: boolean; moved: number; running: string | null; holdsMove: boolean }) => {
    const target = targetOfLink(l);
    if (!target) return;
    const wire = wireTargetOf(target);
    const move = () => {
      // The server counts what it will move: the confirm opens when that count is on the link row (the row says "Counting…" meanwhile).
      const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      setReview({ linkKey: l.client_key, nonce, name });
      store().previewProjectRepoLinkMove(project._id, wire, nonce);
    };
    const offer = firstRowAction(spec, project);
    const first: SheetItem | null = offer === 'undo'
      ? { label: `Undo move of ${spec.moved} ${spec.moved === 1 ? 'session' : 'sessions'}`, onPress: () => store().undoProjectRepoLinkMove(project._id, wire) }
      : offer === 'move' ? { label: 'Move existing sessions', onPress: move } : null;
    showActionSheet(name, [
      ...(first ? [first] : []),
      spec.holdsMove
        ? { label: 'Unlink', detail: 'Undo the move first', onPress: () => appAlert('Undo the move first', 'Unlinking would lose the way back for the sessions this link moved.') }
        : { label: 'Unlink', destructive: true, onPress: () => store().removeProjectRepoLink(project._id, wire) },
    ]);
  };

  return (
    <>
      <SectionLabel
        right={(
          <TouchableOpacity onPress={pickRepo} hitSlop={8} accessibilityRole="button" accessibilityLabel={mine.length ? 'Link another repo' : 'Link a repo'} testID="project-repo-link-add">
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.ghostText, { color: Theme.accent }]}>{mine.length ? 'Link another' : 'Link a repo'}</RNText>
          </TouchableOpacity>
        )}
      >
        Repo
      </SectionLabel>
      {mine.length > 0 && (
        <>
          {mine.map((l) => {
            const spec = linkRowSpec(l, machineNameOf, now);
            return spec ? (
              <LinkRow key={l._id} icon="link" color={Theme.textSecondary} title={spec.name} meta={spec.running ?? (review && reviewed?._id === l._id && !reviewed.preview?.done ? 'Counting…' : (spec.meta ?? (spec.canUndo ? `${spec.moved} moved` : undefined)))} onPress={() => rowActions(l, spec.name, spec)} testID={`project-repo-link-${spec.key}`} />
            ) : null;
          })}
        </>
      )}
    </>
  );
}
