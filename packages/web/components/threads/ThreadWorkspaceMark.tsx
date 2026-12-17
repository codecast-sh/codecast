import { User } from "lucide-react";
import { TeamIcon } from "../TeamIcon";
import { useInboxStore } from "../../store/inboxStore";
import { workspaceMarkOf } from "../../store/priorityOrder";
import { useT } from "../../hooks/useI18n";

/** Where a thread lives, on a card from another workspace than the one on
 *  screen: the team's icon, or the person glyph for Personal, named on hover,
 *  the way a priority chip in the inbox marks a decision from elsewhere.
 *  Threads lists every workspace, so this is how a card says which. */
export function ThreadWorkspaceMark({ teamId, activeTeamId, viewerId }: {
  /** The card's workspace: a team id, or none for Personal. */
  teamId: string | undefined;
  activeTeamId: string | undefined;
  viewerId: string;
}) {
  const t = useT();
  const teams = useInboxStore((s) => s.teams);
  if (String(teamId ?? "") === String(activeTeamId ?? "")) return null;
  const mark = workspaceMarkOf(teamId ? `team:${teamId}` : `user:${viewerId}`, teams, viewerId);
  if (!mark) return null;
  const label = mark.personal ? t("In Personal") : t("In {name}", { name: mark.name });
  return (
    <span className="th-row-workspace" data-thread-workspace={teamId ?? "personal"} title={label} aria-label={label}>
      {mark.personal
        ? <User className="w-3 h-3 text-sol-text-muted" aria-hidden />
        : <TeamIcon icon={mark.icon} color={mark.color} className="w-3 h-3" />}
    </span>
  );
}
