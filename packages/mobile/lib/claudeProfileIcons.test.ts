import { describe, expect, test } from 'bun:test';
import { CLAUDE_PROFILE_ICONS } from '@codecast/shared/contracts/claudeProfileLook';
import { PROFILE_FA_ICONS, profileIconAgent } from './claudeProfileIcons';
// The glyph names the phone draws, checked against the font's own glyph map so a typo can't ship a blank icon.
import glyphs from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/FontAwesome.json';

describe('claude profile icons on the phone', () => {
  test('every icon key is an agent mark or has a FontAwesome glyph that exists', () => {
    for (const icon of CLAUDE_PROFILE_ICONS) {
      const agent = profileIconAgent(icon);
      if (agent) continue;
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
