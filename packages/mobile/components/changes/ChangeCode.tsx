// The code of a change (docs/architecture/changes.md CH12), from where the web page reads it (web lib/changes/page
// codeSourceOf): the author's guide first when there is one, then every file with its counts, its diff a press away. A
// pass groups the files by the session that wrote them. Code nothing here can show says why, with its commits as links.
import { useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import { UNREAD_LINE, type UnreadCause } from '@codecast/shared/changeLifecycle';
import { parsePatch } from '@codecast/convex/convex/fileChanges/patchParser';
import { useT } from '@codecast/web/hooks/useI18n';
import { useRepoAccess } from '@codecast/web/hooks/useRepoAccess';
import { useRepoCompare } from '@codecast/web/hooks/useRepoBrowse';
import { useCommit, usePullRequestDetail, useSyncCommit, useSyncPullRequestDetail } from '@codecast/web/hooks/useSyncTimeline';
import { codeSourceOf, commitsOf, groupFiles, isPass, unseenWriters, type CodeFile, type CodeGroup } from '@codecast/web/lib/changes/page';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { FileDiffCards, type FileDiff } from '@/components/CastDiff';
import { MoreToggle, SectionLabel, objectStyles } from '@/components/objects/ObjectParts';
import { ChangeGuideSteps } from './ChangeGuideSteps';
import { Reading } from './Reading';
import { sessionName, shortSha } from '@/lib/changeScreen';
import { spoken } from '@/lib/spoken';

const FILES_SHOWN = 30;
const FILE_STATUS: Record<string, FileDiff['status']> = { added: 'added', removed: 'deleted', deleted: 'deleted', modified: 'modified', renamed: 'modified', changed: 'modified' };

/** Why there is no code to draw. `empty`: it was read, and holds no file. `error`: the read failed, and another may not. */
type Why = Exclude<UnreadCause, 'loading'> | 'empty' | 'large' | 'error';
const WHY: Record<Why, string> = { ...UNREAD_LINE, empty: 'No files', large: 'Too large to list here', error: "Didn't load" };
type Read = { change: CodeChangeView; retry: () => void };

export function ChangeCode({ change }: { change: CodeChangeView }) {
  // A second try is a fresh read: the part that reads mounts again.
  const [tries, setTries] = useState(0);
  return <Code key={tries} change={change} retry={() => setTries((n) => n + 1)} />;
}

function Code({ change, retry }: Read) {
  const source = codeSourceOf(change);
  switch (source.kind) {
    case 'none': return null;
    case 'loading': return <Frame kind="loading"><Reading /></Frame>;
    case 'unknown': return source.why === 'loading' ? <Frame kind="loading"><Reading /></Frame> : <NoCode change={change} why={source.why} />;
    case 'pull': return <PullCode id={source.id} change={change} retry={retry} />;
    case 'compare': return <CompareCode repository={source.repository} base={source.base} head={source.head} change={change} retry={retry} />;
    case 'commits': return <CommitsCode repository={source.repository} shas={source.shas} change={change} />;
  }
}

function PullCode({ id, change, retry }: { id: string } & Read) {
  const feed = useSyncPullRequestDetail(id);
  const files = usePullRequestDetail(id)?.files as CodeFile[] | undefined;
  if (files?.length) return <Files files={files} change={change} />;
  if (feed.error) return <NoCode change={change} why="error" retry={retry} />;
  return feed.ready ? <NoCode change={change} why={files ? 'empty' : 'none'} /> : <Frame kind="loading"><Reading /></Frame>;
}

function CompareCode({ repository, base, head, change, retry }: { repository: string; base: string; head: string } & Read) {
  const { data, missing, pending, ready, error } = useRepoCompare(repository, base, head);
  // A reader the repository is closed to gets no answer at all, so the wait would never end.
  const access = useRepoAccess(repository);
  if (data?.files?.length) return <Files files={data.files as CodeFile[]} change={change} />;
  if (access.allowed === false && !access.error) return <NoCode change={change} why="unreadable" />;
  if (data) return <NoCode change={change} why={data.truncated ? 'large' : 'empty'} />;
  if (missing || error || access.error || (ready && !pending)) return <NoCode change={change} why="error" retry={retry} />;
  return <Frame kind="loading"><Reading /></Frame>;
}

function CommitsCode({ repository, shas, change }: { repository: string; shas: string[]; change: CodeChangeView }) {
  const t = useT();
  const named = new Map(commitsOf(change).map((c) => [c.sha, c.subject]));
  // Some of a pass is a session's this reader may not see: it is said to be there, and nothing is counted.
  const hidden = isPass(change) ? unseenWriters(change) : 0;
  return (
    <Frame kind="commits" aside={!hidden && shas.length > 1 ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.count}>{t('{count, plural, one {# commit} other {# commits}}', { count: shas.length })}</RNText> : null}>
      <ChangeGuideSteps change={change} />
      {shas.map((sha) => <LandedCommit key={sha} repository={repository} sha={sha} change={change} subject={named.get(sha) ?? null} alone={shas.length === 1} />)}
      {Array.from({ length: hidden }, (_, i) => <Unseen key={`unseen-${i}`} />)}
    </Frame>
  );
}

/** One landed commit: its subject, its sha, and its files once opened. */
function LandedCommit({ repository, sha, change, subject, alone }: { repository: string; sha: string; change: CodeChangeView; subject: string | null; alone: boolean }) {
  const Theme = useTheme();
  const router = useRouter();
  const [open, setOpen] = useState(alone);
  return (
    <RNView testID={`change-commit-code-${shortSha(sha)}`}>
      <TouchableOpacity style={styles.partHead} onPress={() => setOpen((v) => !v)} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={subject ?? shortSha(sha)} accessibilityState={{ expanded: open }}>
        <Feather name="git-commit" size={13} color={Theme.textMuted} />
        <RNText style={styles.partTitle} numberOfLines={2}>{subject ?? shortSha(sha)}</RNText>
        <FontAwesome name={open ? 'angle-up' : 'angle-down'} size={14} color={Theme.textDim} />
      </TouchableOpacity>
      {open ? <CommitFiles sha={sha} change={change} onOpen={() => router.push(`/commit/${repository}/${sha}` as never)} /> : null}
    </RNView>
  );
}

function CommitFiles({ sha, change, onOpen }: { sha: string; change: CodeChangeView; onOpen: () => void }) {
  const t = useT();
  const feed = useSyncCommit(sha);
  const files = useCommit(sha)?.files as CodeFile[] | undefined;
  // One commit of a pass may hold a private session's files too: only what the reader's own sessions wrote is listed.
  const shown = files && unseenWriters(change) ? groupFiles(change, files)?.flatMap((g) => g.files) ?? files : files;
  return (
    <>
      {shown?.length ? <CodeFiles files={shown} /> : feed.ready || feed.error ? null : <Reading />}
      <TouchableOpacity style={styles.openCommit} onPress={onOpen} activeOpacity={0.6} accessibilityRole="link" testID="change-open-commit">
        <RNText style={objectStyles.ghostText}>{t('Open {id}', { id: shortSha(sha) })}</RNText>
      </TouchableOpacity>
    </>
  );
}

function Files({ files, change }: { files: CodeFile[]; change: CodeChangeView }) {
  const t = useT();
  const groups = groupFiles(change, files);
  // A pass with a session this reader may not see has files they are not told of, so it has no count.
  const counted = groups?.some((g) => g.unseen) ? null : files;
  return (
    <Frame kind="files" aside={counted ? <Counts files={counted} /> : null}>
      <ChangeGuideSteps change={change} />
      {groups ? <RNView style={styles.parts}>{groups.map((g) => <Group key={g.key} group={g} />)}</RNView> : <CodeFiles files={files} />}
      {groups && !groups.length ? <RNText style={styles.note}>{t('No files')}</RNText> : null}
    </Frame>
  );
}

/** A session of a pass this reader may not see: that it wrote some, and no more. */
function Unseen() {
  const t = useT();
  const Theme = useTheme();
  return <RNView style={styles.partHead} testID="change-code-unseen"><Feather name="lock" size={12} color={Theme.textDim} /><RNText style={[styles.partTitle, styles.quiet]}>{t('Private session')}</RNText></RNView>;
}

/** The files one session of a pass wrote, under its commit's subject. */
function Group({ group: g }: { group: CodeGroup }) {
  const t = useT();
  const router = useRouter();
  const Theme = useTheme();
  const w = g.writer;
  if (g.unseen) return <Unseen />;
  const name = w ? w.commit_subject || sessionName(w) || t('a session') : t('Other files');
  const head = (
    <>
      <RNText style={[styles.partTitle, !w && styles.quiet]} numberOfLines={2}>{name}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.count}>{g.files.length}</RNText>
    </>
  );
  return (
    <RNView testID="change-code-part">
      {w
        ? <TouchableOpacity style={styles.partHead} onPress={() => router.push(`/session/${w.conversation_id}` as never)} activeOpacity={0.6} accessibilityRole="link">{head}</TouchableOpacity>
        : <RNView style={styles.partHead}>{head}</RNView>}
      <CodeFiles files={g.files} />
    </RNView>
  );
}

/** A list of files, one row each: the ones with a patch open their diff, the rest keep their counts. */
export function CodeFiles({ files }: { files: ReadonlyArray<CodeFile> }) {
  const [all, setAll] = useState(false);
  const shown = all ? files : files.slice(0, FILES_SHOWN);
  const diffs = useMemo(() => shown.map((f): FileDiff => ({ path: f.filename, status: FILE_STATUS[f.status ?? ''] ?? 'modified', hunks: f.patch ? parsePatch(f.patch).hunks : [] })), [shown]);
  const open = diffs.filter((d) => d.hunks.length);
  const bare = shown.filter((_, i) => !diffs[i]!.hunks.length);
  return (
    <>
      <FileDiffCards files={open} folded bare={bare.map((f) => ({ path: f.filename, status: FILE_STATUS[f.status ?? ''] ?? 'modified', additions: f.additions ?? 0, deletions: f.deletions ?? 0 }))} />
      <MoreToggle hidden={files.length - FILES_SHOWN} open={all} onPress={() => setAll((v) => !v)} />
    </>
  );
}

function Counts({ files }: { files: ReadonlyArray<CodeFile> }) {
  const Theme = useTheme();
  const t = useT();
  const sum = (k: 'additions' | 'deletions') => files.reduce((n, f) => n + (f[k] ?? 0), 0);
  return (
    <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.count} testID="change-code-totals">
      {t('{count, plural, one {# file} other {# files}}', { count: files.length })}
      <RNText style={[styles.totals, { color: Theme.green }]}>{`  +${sum('additions')}`}</RNText>
      <RNText style={[styles.totals, { color: Theme.red }]}>{` −${sum('deletions')}`}</RNText>
    </RNText>
  );
}

/** No code to draw: why, another try where one may do, and the commits it is known by. */
function NoCode({ change, why, retry }: { change: CodeChangeView; why: Why; retry?: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const commits = commitsOf(change);
  return (
    <Frame kind="unknown">
      <RNText style={styles.note} testID="change-code-why">{t(WHY[why])}</RNText>
      {retry ? (
        <TouchableOpacity style={styles.openCommit} onPress={retry} activeOpacity={0.6} accessibilityRole="button" testID="change-code-retry">
          <RNText style={objectStyles.ghostText}>{t('Try again')}</RNText>
        </TouchableOpacity>
      ) : null}
      {commits.length && change.repository ? (
        <RNView style={objectStyles.list}>
          {commits.map((c) => (
            <TouchableOpacity key={c.sha} style={styles.commit} onPress={() => router.push(`/commit/${change.repository}/${c.sha}` as never)} activeOpacity={0.6} accessibilityRole="link" accessibilityLabel={spoken(c.subject, shortSha(c.sha))} testID="change-code-commit">
              <RNText style={styles.partTitle} numberOfLines={2}>{c.subject ?? shortSha(c.sha)}</RNText>
              {c.subject ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.sha}>{shortSha(c.sha)}</RNText> : null}
              <FontAwesome name="angle-right" size={14} color={Theme.textDim} />
            </TouchableOpacity>
          ))}
        </RNView>
      ) : null}
    </Frame>
  );
}

function Frame({ kind, aside, children }: { kind: string; aside?: ReactNode; children: ReactNode }) {
  const t = useT();
  return (
    <RNView style={objectStyles.section} testID={`change-code-${kind}`}>
      <SectionLabel right={aside ?? undefined}>{t('Code')}</SectionLabel>
      {children}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  parts: { gap: Spacing.md },
  partHead: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: 4 },
  partTitle: { flex: 1, fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: Theme.text },
  quiet: { color: Theme.textMuted },
  count: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  totals: { ...codeFont, fontSize: 12 },
  openCommit: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  sha: { ...codeFont, fontSize: 12, color: Theme.textMuted },
  commit: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingVertical: Spacing.sm, paddingHorizontal: Spacing.md, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.bgHighlight },
  note: { fontSize: 13, color: Theme.textMuted, paddingBottom: Spacing.sm },
}));
