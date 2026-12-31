// The deploys a landed change waits on a person to press, in its head (docs/architecture/changes.md CH2 press_deploy):
// one button to a target this person can send it to, each reviewed first. Where none can be sent from here, the way to
// the Deploys screen, with the first reason why.
import { View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { useT } from '@codecast/web/hooks/useI18n';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { ActionButton, objectStyles } from '@/components/objects/ObjectParts';
import { useDeployWaits } from './useDeployWaits';

export function DeployPresses({ change, live }: { change: CodeChangeView; /** Its own read stands: without it nothing is sent from here. */ live: boolean }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const waits = useDeployWaits(change);
  const mine = live ? waits.filter((w) => w.press) : [];
  if (mine.length) {
    return (
      <RNView style={objectStyles.verbs}>
        {mine.map((w) => <ActionButton key={w.name} icon="cloud-upload" label={t('Deploy {target}', { target: w.name })} color={Theme.blue} filled onPress={w.press!} testID={`change-deploy-${w.name}`} />)}
      </RNView>
    );
  }
  const stuck = waits.find((w) => w.why);
  return (
    <RNView style={[objectStyles.verbs, { alignItems: 'center' }]}>
      <ActionButton icon="arrow-right" label={t('Open Deploys')} color={Theme.blue} filled onPress={() => router.push('/deploys' as never)} testID="change-act-deploys" />
      {stuck ? <RNText style={[objectStyles.dim, { flexShrink: 1 }]} testID="change-deploy-why">{`${stuck.name} · ${stuck.why}`}</RNText> : null}
    </RNView>
  );
}
