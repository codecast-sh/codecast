import { View as RNView } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '@/constants/Theme';
import { WebIcon, useWebColor } from '@/components/marks';
import { APP_LOOK } from '@codecast/web/lib/appLook';
import { CODECAST_TRACKER, trackerName } from '@/lib/taskTrackerView';
import { CODECAST_MARK_ARROW_PATH, CODECAST_MARK_C_PATH, CODECAST_MARK_VIEWBOX } from '@codecast/shared/render/codecastMark';

const look = (id: string) => (APP_LOOK as Record<string, { icon: unknown; accent: string } | undefined>)[id];

/** A tracker's mark, as web's TrackerIcon draws it: codecast's own for its own
 *  tasks, the provider's glyph in its accent for a synced one, a plug for a
 *  provider this build does not know. It names its tracker to a screen reader,
 *  so a row that carries it reads "... GitHub". */
export function TrackerMark({ id, size = 12 }: { id: string; size?: number }) {
  const Theme = useTheme();
  const own = look(id);
  const accent = useWebColor(own?.accent ?? 'var(--sol-green)');
  return (
    <RNView style={{ width: size, height: size }} accessibilityLabel={trackerName(id)} testID={`tracker-mark-${id}`}>
      {id === CODECAST_TRACKER ? (
        <Svg width={size} height={size} viewBox={CODECAST_MARK_VIEWBOX}>
          <Path d={CODECAST_MARK_C_PATH} fill={Theme.textMuted} />
          <Path d={CODECAST_MARK_ARROW_PATH} fill="#e86c5d" />
        </Svg>
      ) : (
        <WebIcon icon={own?.icon ?? APP_LOOK.app.icon} color={accent} size={size} />
      )}
    </RNView>
  );
}
