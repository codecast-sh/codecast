import type { ChangeTone } from '@codecast/shared/changeLifecycle';
import type { Palette } from '@/constants/Theme';

/** The web's change tones in the phone's palette. */
export const changeColor = (t: Palette, tone: ChangeTone) =>
  ({ yellow: t.yellow, muted: t.textMuted, blue: t.blue, orange: t.orange, red: t.red, green: t.green, dim: t.textDim })[tone];
