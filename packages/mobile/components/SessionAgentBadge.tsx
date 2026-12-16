import { AgentLogoSvg } from '@/components/AgentLogo';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { claudeProfileOf, useSessionClaudeProfile, type ClaudeProfileRow } from '@/hooks/useSessionClaudeProfile';
import type { SessionClaudeProfile } from '@codecast/shared/contracts/claudeProfileSession';

/** The little agent tile on a session's face. A Claude Code session under a
 *  provider profile wears the profile's icon: its color as the tile (a brand
 *  tile keeps its logo and takes the color as a ring). Every other session
 *  draws the agent's tile as ever, with no roster read. */
export function SessionAgentBadge({ row, size }: { row: ClaudeProfileRow & { agent_type?: string | null }; size: number }) {
  const agentType = row.agent_type || 'claude_code';
  if (!claudeProfileOf(row)) return <AgentLogoSvg agentType={agentType} size={size} />;
  return <ProfiledAgentBadge row={row} size={size} />;
}

function ProfiledAgentBadge({ row, size }: { row: ClaudeProfileRow; size: number }) {
  const profile = useSessionClaudeProfile(row);
  return profile ? <ProfileBadge profile={profile} size={size} /> : <AgentLogoSvg agentType="claude_code" size={size} />;
}

/** A profile's tile, for the header and rows that already hold the profile. */
export function ProfileBadge({ profile, size }: { profile: Pick<SessionClaudeProfile, 'icon' | 'color'>; size: number }) {
  return <ClaudeProfileMark icon={profile.icon} color={profile.color} size={size} tile />;
}
