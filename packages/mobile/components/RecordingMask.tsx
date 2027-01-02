// Keeps what it wraps out of the iPhone's session recording (lib/analytics.ts
// records a sample, with pictures unmasked). The label is PostHog's own mark
// for one view, written as its PostHogMaskView writes it; that component is not
// imported because the SDK loads only when the phone reports at all.
//
// PostHog paints over a marked view only when its rectangle differs from the
// whole window's: one that fills the window is skipped as a root view, and the
// picture in it would be recorded. So `window`, for a picture shown full screen
// in a modal, reaches one point past the bottom edge. A modal is outside the
// view that opened it and needs a mask of its own.
import type { ReactNode } from 'react';
import { View as RNView, type StyleProp, type ViewStyle } from 'react-native';

const PAST_THE_WINDOW: ViewStyle = { position: 'absolute', top: 0, left: 0, right: 0, bottom: -1 };

export function RecordingMask({ on = true, window, style, children }: { on?: boolean; window?: boolean; style?: StyleProp<ViewStyle>; children: ReactNode }) {
  if (!on) return window ? <>{children}</> : <RNView style={style}>{children}</RNView>;
  return (
    <RNView accessibilityLabel="ph-no-capture" importantForAccessibility="no" collapsable={false} style={window ? PAST_THE_WINDOW : style}>
      {children}
    </RNView>
  );
}
