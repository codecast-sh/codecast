// The name of the flow a run ran, over the run's screen: a press opens that flow's own screen, the one its repository
// runs (hooks/useFlowLibrary.ts useFlowPages, as the web's run card links it). Plain text where the workspace lists no
// such flow.
import { TouchableOpacity } from 'react-native';
import { useRouter } from 'expo-router';
import { useFlowPages } from '@codecast/web/hooks/useFlowLibrary';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';

type Pages = Parameters<typeof useFlowPages>;

export function RunFlowLink({ run, flow, label }: { run: NonNullable<Pages[1]['run']>; flow: Pages[0]; label: string }) {
  const Theme = useTheme();
  const router = useRouter();
  const { page } = useFlowPages(flow, { run });
  return (
    <TouchableOpacity disabled={!page} onPress={() => { if (page) router.push(`/flow/${encodeURIComponent(page)}` as never); }} activeOpacity={0.6} testID="run-flow">
      <Text style={{ ...codeFont, fontSize: 12, color: page ? Theme.blue : Theme.textMuted, marginBottom: 6 }} numberOfLines={1}>{label}</Text>
    </TouchableOpacity>
  );
}
