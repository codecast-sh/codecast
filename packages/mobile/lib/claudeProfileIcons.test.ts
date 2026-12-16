import { describe, expect, test } from 'bun:test';
import { CLAUDE_PROFILE_ICONS } from '@codecast/shared/contracts/claudeProfileLook';
import { PROFILE_FA_ICONS, profileIconAgent, resyncProfileName } from './claudeProfileIcons';
// The glyph names the phone draws, checked against the font's own glyph map so a typo can't ship a blank icon.
import glyphs from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/FontAwesome.json';

describe('claude profile icons on the phone', () => {
  test('every icon key is an agent mark, the Kimi monogram or has a FontAwesome glyph that exists', () => {
    for (const icon of CLAUDE_PROFILE_ICONS) {
      const agent = profileIconAgent(icon);
      if (agent || icon === 'kimi') continue;
      const name = PROFILE_FA_ICONS[icon as keyof typeof PROFILE_FA_ICONS];
      expect(name).toBeDefined();
      expect(name in (glyphs as Record<string, number>)).toBe(true);
    }
  });

  test('the two agent marks name their agents', () => {
    expect(profileIconAgent('claude')).toBe('claude_code');
    expect(profileIconAgent('opencode')).toBe('opencode');
    expect(profileIconAgent('plug')).toBeNull();
  });
});

describe('a profile name field', () => {
  const state = (value: string, committed: string) => ({ value, committed });

  test('follows a rename made elsewhere, until the person types', () => {
    expect(resyncProfileName(state('Go', 'Go'), 'Go Pro')).toEqual(state('Go Pro', 'Go Pro'));
    const typing = state('Go 2', 'Go');
    expect(resyncProfileName(typing, 'Go Pro')).toBe(typing);
  });

  test('goes back to the stored name when a save was refused', () => {
    // The person saved "New" (value and committed both "New") and the server kept "Old".
    expect(resyncProfileName(state('New', 'New'), 'Old')).toEqual(state('Old', 'Old'));
  });

  test('leaves a settled field alone', () => {
    const settled = state('Go', 'Go');
    expect(resyncProfileName(settled, 'Go')).toBe(settled);
  });
});

describe('the profile sheet rows keep the app face', () => {
  test('a model id with a weight sets no fontFamily of its own (a family + weight pair falls back to the system font on iOS)', async () => {
    const source = await Bun.file(new URL('../components/ClaudeProfileSheetRows.tsx', import.meta.url)).text();
    expect(source).not.toMatch(/fontFamily/);
  });
});
