// The phone's glyph for each Claude provider profile icon key (shared
// contracts/claudeProfileLook): FontAwesome names for the generic ones. The two
// agent marks are drawn by AgentGlyph, not named here. Kept free of React
// Native so the mapping is testable.
import type { ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';

export type GenericProfileIcon = Exclude<ClaudeProfileIcon, 'claude' | 'opencode'>;

export const PROFILE_FA_ICONS: Record<GenericProfileIcon, string> = {
  plug: 'plug', cloud: 'cloud', server: 'server', globe: 'globe', zap: 'bolt', star: 'star', flame: 'fire', cpu: 'microchip',
};

/** The agent whose mark an icon key draws, or null for a generic icon. */
export function profileIconAgent(icon: ClaudeProfileIcon): 'claude_code' | 'opencode' | null {
  return icon === 'claude' ? 'claude_code' : icon === 'opencode' ? 'opencode' : null;
}
