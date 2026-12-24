import { View as RNView } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTheme } from '@/constants/Theme';
import { WebIcon, useWebColor } from '@/components/marks';
import { APP_LOOK, TRACKER_LOOK } from '@codecast/web/lib/appLook';
import { CODECAST_TRACKER, trackerName } from '@/lib/taskTrackerView';
import { trackerMarkShape } from '@codecast/shared/render/trackerMarks';
import { CODECAST_MARK_ARROW_PATH, CODECAST_MARK_C_PATH, CODECAST_MARK_VIEWBOX } from '@codecast/shared/render/codecastMark';

/** A tracker's mark, as web's TrackerIcon draws it: codecast's own for its own
 *  tasks, the tracker's own logo (the paths web draws, shared/render/trackerMarks)
 *  in its accent for any other, a plug for a provider this build does not know.
 *  It names its tracker to a screen reader, so a row that carries it reads
 *  "... GitHub"; `silent` where the name is written beside it, so it is not
 *  read twice. */
export function TrackerMark({ id, size = 12, silent = false }: { id: string; size?: number; silent?: boolean }) {
  const Theme = useTheme();
  const own = TRACKER_LOOK[id];
  const logo = trackerMarkShape(id);
  const accent = useWebColor(own?.accent ?? 'var(--sol-green)');
  return (
    <RNView
      style={{ width: size, height: size }}
      accessibilityLabel={silent ? undefined : trackerName(id)}
      accessibilityElementsHidden={silent}
      importantForAccessibility={silent ? 'no-hide-descendants' : 'auto'}
      testID={`tracker-mark-${id}`}
    >
      {id === CODECAST_TRACKER ? (
        <Svg width={size} height={size} viewBox={CODECAST_MARK_VIEWBOX}>
          <Path d={CODECAST_MARK_C_PATH} fill={Theme.textMuted} />
          <Path d={CODECAST_MARK_ARROW_PATH} fill="#e86c5d" />
        </Svg>
      ) : logo ? (
        <Svg width={size} height={size} viewBox={logo.viewBox}>
          {logo.paths.map((d) => <Path key={d} d={d} fill={accent} fillRule={logo.evenOdd ? 'evenodd' : undefined} />)}
        </Svg>
      ) : (
        <WebIcon icon={APP_LOOK.app.icon} color={accent} size={size} />
      )}
    </RNView>
  );
}
