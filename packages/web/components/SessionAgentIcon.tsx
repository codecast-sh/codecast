import { tActive } from "@codecast/shared/i18n";
import { sessionProfileIdOf, type SessionProfile } from "@codecast/shared/contracts/agentProfileSession";
import { AgentTypeIcon } from "./AgentTypeIcon";
import { ClaudeProfileGlyph } from "./ClaudeProfileGlyph";
import { useSessionProfile, type ProfileRow } from "../hooks/useSessionProfile";

type IconProps = { className?: string; mono?: boolean; labeled?: boolean; quiet?: boolean; hint?: string };

/**
 * The agent mark of a session row. A Claude Code or Codex session under a
 * provider profile wears that profile's icon in its color, named "<agent>, via
 * <profile>" on hover; every other session draws exactly the AgentTypeIcon it
 * always did, with no store read.
 *
 * `profile` is the look a parent already resolved (null: a plain session). A
 * card passes it from its one store subscription (SessionCard), so the icon
 * mounts no subscription of its own; with it left out, a profiled row reads the
 * roster itself (useSessionProfile), as the header and other lists do.
 */
export function SessionAgentIcon({ row, profile, ...icon }: { row: ProfileRow; profile?: SessionProfile | null } & IconProps) {
  const agentType = row.agent_type || "claude_code";
  if (profile !== undefined) return profile ? <ProfileAgentMark agentType={agentType} profile={profile} {...icon} /> : <AgentTypeIcon agentType={agentType} {...icon} />;
  if (!sessionProfileIdOf(row)) return <AgentTypeIcon agentType={agentType} {...icon} />;
  return <ProfiledAgentIcon row={row} {...icon} />;
}

function ProfiledAgentIcon({ row, ...icon }: { row: ProfileRow } & IconProps) {
  const profile = useSessionProfile(row);
  const agentType = row.agent_type || "claude_code";
  return profile ? <ProfileAgentMark agentType={agentType} profile={profile} {...icon} /> : <AgentTypeIcon agentType={agentType} {...icon} />;
}

/** The agent's mark, drawn as the profile's icon. Inside a tinted tile (`mono`) it takes the tile's ink, not the profile's color, which would vanish into it. */
function ProfileAgentMark({ agentType, profile, className, hint, mono, ...icon }: { agentType: string; profile: SessionProfile } & IconProps) {
  const via = tActive("via {name}", { name: profile.name });
  return (
    <AgentTypeIcon
      agentType={agentType}
      className={className}
      {...icon}
      hint={hint ? `${via} · ${hint}` : via}
      glyph={<ClaudeProfileGlyph icon={profile.icon} color={profile.color} mono={mono} className="size-full" />}
    />
  );
}
