// A plain session's mark (SessionMark, SessionTag.tsx): the small square that
// leads a session row, so a long list of sessions can be told apart at a
// glance. Its colour is the session's workspace (the same swatch as that
// workspace's row in the sidebar), and the glyph inside is the agent running
// it, drawn in the same ink.
import { SessionAgentIcon } from "../SessionAgentIcon";
import type { SessionProfile } from "@codecast/shared/contracts/agentProfileSession";
import type { ProfileRow } from "../../hooks/useSessionProfile";
import { workspaceNameOf, workspaceColorOf } from "../../lib/projectColors";
import { useWorkspaceColor } from "../../lib/labelColors";
import { useRepoIconView } from "../../hooks/useRepoIcon";
import { RepoIconMark } from "./RepoIconMark";

/** The workspace tile alone, with no face lookup. */
export function WorkspaceTile({ row, size = 20, showAgent = true, quiet, className = "", profile }: {
  row: Omit<ProfileRow, "agent_type"> & { agent_type?: unknown; git_root?: unknown; project_path?: unknown; git_remote_url?: unknown; user_id?: unknown };
  size?: number;
  /** Off, the tile carries the workspace's first letter instead of the agent. */
  showAgent?: boolean;
  /** The agent mark keeps no tooltip (SessionMark's `quiet`). */
  quiet?: boolean;
  className?: string;
  /** The profile look a card already resolved (null: plain); left out, a profiled row reads its own. */
  profile?: SessionProfile | null;
}) {
  const colorOf = useWorkspaceColor();
  const workspace = workspaceNameOf({ git_root: str(row.git_root), project_path: str(row.project_path) });
  const color = workspaceColorOf(workspace, colorOf);
  const agent = str(row.agent_type) || "claude_code";
  // The repo's icon, when it has one: it fills the tile in place of the letter, and the agent mark moves to the corner.
  const repoIcon = useRepoIconView(row);
  // The agent glyph names itself and its workspace on hover; the letter tile has only the title.
  const glyph = showAgent ? <SessionAgentIcon row={{ ...row, agent_type: agent }} profile={profile} mono quiet={quiet} className="h-[58%] w-[58%]" hint={workspace ?? undefined} /> : null;
  if (repoIcon) {
    const plain = glyph ?? <span aria-hidden className="font-semibold uppercase leading-none" style={{ fontSize: Math.round(size * 0.55) }}>{(workspace ?? "·").charAt(0)}</span>;
    return (
      <span
        data-cc-mark
        data-repo-icon-tile
        title={workspace ?? undefined}
        className={`relative inline-flex shrink-0 select-none items-center justify-center rounded-[5px] ${color.text} ${className}`}
        style={{ width: size, height: size, backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)", padding: Math.max(1, Math.round(size * 0.08)) }}
      >
        <RepoIconMark view={repoIcon} size={size} fallback={plain} />
        {showAgent && (
          <span className="absolute -bottom-[3px] -right-[3px] flex h-[45%] w-[45%] items-center justify-center rounded-[3px] bg-sol-bg ring-1 ring-sol-border/60">
            <SessionAgentIcon row={{ ...row, agent_type: agent }} profile={profile} quiet className="h-[80%] w-[80%]" />
          </span>
        )}
      </span>
    );
  }
  return (
    <span
      data-cc-mark
      title={glyph ? undefined : workspace ?? undefined}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-[5px] ${color.text} ${className}`}
      style={{ width: size, height: size, backgroundColor: "color-mix(in srgb, currentColor 14%, transparent)" }}
    >
      {glyph ?? (
        <span aria-hidden className="font-semibold uppercase leading-none" style={{ fontSize: Math.round(size * 0.55) }}>
          {(workspace ?? "·").charAt(0)}
        </span>
      )}
    </span>
  );
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
