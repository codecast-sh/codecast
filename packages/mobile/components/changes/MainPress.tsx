// Main's own CI is red, so nothing lands (docs/architecture/changes.md CH2 main_run): the commit on main it failed at,
// from what the repository's deploy queues hold, else main's newest commit. Its screen has its checks.
import { View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { useRepoLog } from '@codecast/web/hooks/useRepoBrowse';
import { useDeployTargets } from '@codecast/web/hooks/useSyncDeployTargets';
import { useT } from '@codecast/web/hooks/useI18n';
import { isPrivateLink } from '@codecast/shared/contracts/codeChange';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { teamWorkspaceKey } from '@codecast/web/lib/workspaceScope';
import { ActionButton, objectStyles } from '@/components/objects/ObjectParts';
import { useTheme } from '@/constants/Theme';

export function MainPress({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const { repository } = change;
  const team = change.workspace.startsWith('team:') ? change.workspace.slice(5) : null;
  const { targets } = useDeployTargets(team ? teamWorkspaceKey(team) : null);
  const red = targets.find((x) => x.repository.toLowerCase() === repository?.toLowerCase() && x.queue.head_ci === 'failed' && x.queue.head_sha)?.queue.head_sha ?? null;
  const base = change.pr && !isPrivateLink(change.pr) ? change.pr.base_ref : null;
  const branch = base || 'main';
  const { commits } = useRepoLog(red ? undefined : repository, branch, undefined);
  const sha = red ?? commits[0]?.sha ?? null;
  if (!repository || !sha) return null;
  return (
    <RNView style={objectStyles.verbs}>
      <ActionButton icon="arrow-right" label={red ? t('Open the failing commit') : t('Open the newest commit on {branch}', { branch })} color={Theme.blue} filled onPress={() => router.push(`/commit/${repository}/${sha}` as never)} testID="change-act-main" />
    </RNView>
  );
}
