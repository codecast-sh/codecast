import { tActive } from "@codecast/shared/i18n";
import type { SessionClaudeProfile } from "@codecast/shared/contracts/claudeProfileSession";
import { AgentTypeIcon } from "./AgentTypeIcon";
import { ClaudeProfileGlyph } from "./ClaudeProfileGlyph";
import { claudeProfileOf, useSessionClaudeProfile, type ClaudeProfileRow } from "../hooks/useSessionClaudeProfile";

type IconProps = { className?: string; mono?: boolean; labeled?: boolean; quiet?: boolean; hint?: string };

/**
 * The agent mark of a session row. A Claude Code session under a provider
 * profile wears that profile's icon in its color, named "Claude Code, via
 * <profile>" on hover; every other session draws exactly the AgentTypeIcon it
 * always did, with no store read.
 *
 * `profile` is the look a parent already resolved (null: a plain session). A
 * card passes it from its one store subscription (SessionCard), so the icon
 * mounts no subscription of its own; with it left out, a profiled row reads the
 * roster itself (useSessionClaudeProfile), as the header and other lists do.
 */
export function SessionAgentIcon({ row, profile, ...icon }: { row: ClaudeProfileRow & { agent_type?: string | null }; profile?: SessionClaudeProfile | null } & IconProps) {
  if (profile !== undefined) return profile ? <ProfileAgentMark profile={profile} {...icon} /> : <AgentTypeIcon agentType={row.agent_type || "claude_code"} {...icon} />;
  if (!claudeProfileOf(row)) return <AgentTypeIcon agentType={row.agent_type || "claude_code"} {...icon} />;
  return <ProfiledAgentIcon row={row} {...icon} />;
}

function ProfiledAgentIcon({ row, ...icon }: { row: ClaudeProfileRow } & IconProps) {
  const profile = useSessionClaudeProfile(row);
  return profile ? <ProfileAgentMark profile={profile} {...icon} /> : <AgentTypeIcon agentType="claude_code" {...icon} />;
}

/** Claude Code's mark, drawn as the profile's icon. Inside a tinted tile (`mono`) it takes the tile's ink, not the profile's color, which would vanish into it. */
function ProfileAgentMark({ profile, className, hint, mono, ...icon }: { profile: SessionClaudeProfile } & IconProps) {
  const via = tActive("via {name}", { name: profile.name });
  return (
    <AgentTypeIcon
      agentType="claude_code"
      className={className}
      {...icon}
      hint={hint ? `${via} · ${hint}` : via}
      glyph={<ClaudeProfileGlyph icon={profile.icon} color={profile.color} mono={mono} className="size-full" />}
    />
  );
}
