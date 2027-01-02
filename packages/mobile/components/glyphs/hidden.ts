// An icon font draws a private-use character, which a screen reader would stop on or read out as noise. The words beside
// it say what it means, so it is kept from VoiceOver and TalkBack unless it is given a name of its own.
const HIDDEN = { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' } as const;

export const unheard = (label?: string) => (label ? null : HIDDEN);
