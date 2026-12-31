// A task's flow runs that no change holds, under its changes: each opens its own screen.
import { View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { flowName } from '@codecast/shared/contracts/flowPool';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import type { ReportRun } from '@codecast/web/lib/line/runReport';
import { compactAge } from '@codecast/web/lib/threadState';
import { EntityKindIcon } from '@/components/marks';
import { useTheme } from '@/constants/Theme';
import { LinkRow, SectionLabel, objectStyles } from '@/components/objects/ObjectParts';

export function LooseRuns({ runs }: { runs: ReadonlyArray<ReportRun> }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const now = useCoarseNow(60_000);
  if (!runs.length) return null;
  return (
    <RNView style={objectStyles.section} testID="task-loose-runs">
      <SectionLabel>{t('Runs')}</SectionLabel>
      <RNView style={objectStyles.list}>
        {runs.map((r) => <LinkRow key={r._id} mark={<EntityKindIcon type="flow" size={13} color={Theme.textMuted} />} color={Theme.textMuted} title={flowName({ name: r.workflow_name })} meta={compactAge(Math.max(0, now - r.created_at))} onPress={() => router.push(`/run/${r._id}` as never)} testID={`task-run-${r._id}`} />)}
      </RNView>
    </RNView>
  );
}
