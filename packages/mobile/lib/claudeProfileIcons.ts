// The phone's glyph for each Claude provider profile icon key (shared
// contracts/claudeProfileLook): FontAwesome names for the generic ones. The two
// agent marks are drawn by AgentGlyph and Kimi's monogram from its shared path
// (ClaudeProfileMark), so none of them is named here. Kept free of React
// Native so the mapping is testable.
import type { ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';

export type GenericProfileIcon = Exclude<ClaudeProfileIcon, 'claude' | 'opencode' | 'kimi'>;

export const PROFILE_FA_ICONS: Record<GenericProfileIcon, string> = {
  plug: 'plug', cloud: 'cloud', server: 'server', globe: 'globe', zap: 'bolt', star: 'star', flame: 'fire', cpu: 'microchip',
};

/** The agent whose mark an icon key draws, or null for a generic icon. */
export function profileIconAgent(icon: ClaudeProfileIcon): 'claude_code' | 'opencode' | null {
  return icon === 'claude' ? 'claude_code' : icon === 'opencode' ? 'opencode' : null;
}

/** A name field's text and the name it last saved. A name changed elsewhere
 *  (another device, a rejected save) replaces the text unless the person has
 *  typed something since: the same rule as the web row. */
export function resyncProfileName(state: { value: string; committed: string }, storedName: string): { value: string; committed: string } {
  if (storedName !== state.committed && state.value === state.committed) return { value: storedName, committed: storedName };
  return state;
}
