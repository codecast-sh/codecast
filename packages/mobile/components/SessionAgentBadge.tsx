import { AgentLogoSvg } from '@/components/AgentLogo';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { sessionProfileIdOf, useSessionProfile, type ProfileRow } from '@/hooks/useSessionProfile';
import type { SessionProfile } from '@codecast/shared/contracts/agentProfileSession';

/** The little agent tile on a session's face. A Claude Code or Codex session
 *  under a provider profile wears the profile's icon: its color as the tile (a brand
 *  tile keeps its logo and takes the color as a ring). Every other session
 *  draws the agent's tile as ever, with no roster read. */
export function SessionAgentBadge({ row, size }: { row: ProfileRow; size: number }) {
  const agentType = row.agent_type || 'claude_code';
  if (!sessionProfileIdOf(row)) return <AgentLogoSvg agentType={agentType} size={size} />;
  return <ProfiledAgentBadge row={row} size={size} />;
}

function ProfiledAgentBadge({ row, size }: { row: ProfileRow; size: number }) {
  const profile = useSessionProfile(row);
  return profile ? <ProfileBadge profile={profile} size={size} /> : <AgentLogoSvg agentType={row.agent_type || 'claude_code'} size={size} />;
}

/** A profile's tile, for the header and rows that already hold the profile. */
export function ProfileBadge({ profile, size }: { profile: Pick<SessionProfile, 'icon' | 'color'>; size: number }) {
  return <ClaudeProfileMark icon={profile.icon} color={profile.color} size={size} tile />;
}
