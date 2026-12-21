// Where a run's landing stands in its repository's lease line ("6th in line since 13:24", "holds the lease since
// 15:40"), read from the run row's lease_place: the phone's run screen and flow strip say it as the web and CLI do.

import type { StyleProp, TextStyle } from 'react-native';
import { leasePlaceWords, type LeasePlace } from '@codecast/shared/contracts/leasePlace';
import { Text } from '@/components/Themed';
import { CHROME_FONT_CAP, useTheme } from '@/constants/Theme';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';

export function LeasePlaceText({ place, style }: { place: LeasePlace; style?: StyleProp<TextStyle> }) {
  const Theme = useTheme();
  const now = useCoarseNow(60_000);
  return (
    <Text style={[style, { color: Theme.cyan, fontVariant: ['tabular-nums'] }]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP} testID="run-lease-place">
      {leasePlaceWords(place, now)}
    </Text>
  );
}
