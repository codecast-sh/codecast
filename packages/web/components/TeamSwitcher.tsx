import { useRouter } from "next/navigation";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { useSwitchWorkspace } from "../hooks/useSwitchWorkspace";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { useT } from "../hooks/useI18n";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuLabel,
} from "./ui/dropdown-menu";
import { Check, ChevronDown, LogIn, Plus, User, UserPlus } from "lucide-react";
import { useState, Suspense, forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { TeamCrest } from "./team/TeamCrest";
import { lazyNamed } from "../lib/lazyNamed";

const InviteModal = lazyNamed(() => import("./InviteModal"), "InviteModal");

/** The picker's trigger: the workspace's crest (or the person glyph) and its
 *  name. In the rail it is the header of the workspace's block of pages, so it
 *  spans the rail's width; narrow, it is the crest alone. */
export const TeamSwitcherButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    team?: { icon?: string; icon_color?: string } | null;
    label: string;
    variant?: "bar" | "rail";
    isNarrow?: boolean;
  }
>(function TeamSwitcherButton({ team, label, variant = "bar", isNarrow = false, ...props }, ref) {
  const rail = variant === "rail";
  const crest = team ? (
    <TeamCrest icon={team.icon} color={team.icon_color} size="sm" className="w-5 h-5 rounded" />
  ) : (
    <span className="flex h-5 w-5 items-center justify-center"><User className="w-4 h-4 text-sol-text-muted" /></span>
  );
  if (rail && isNarrow) {
    return (
      <button ref={ref} {...props} title={label} className="relative flex w-full justify-center py-2.5 transition-colors hover:bg-sol-bg-alt data-[state=open]:bg-sol-bg-alt">
        <span className="relative flex">{crest}</span>
      </button>
    );
  }
  return (
    <button
      ref={ref}
      {...props}
      data-cc-team-trigger={variant}
      className={rail
        ? "flex w-full items-center gap-3 px-4 py-2 text-sm text-left transition-colors hover:bg-sol-bg-alt/70 data-[state=open]:bg-sol-bg-alt/70"
        : "flex h-7 items-center gap-1.5 pl-1 pr-1.5 rounded-md text-sm transition-colors hover:bg-sol-bg-alt data-[state=open]:bg-sol-bg-alt modern:h-control-sm modern:rounded-control modern:text-ui modern:font-medium modern:hover:bg-sol-text/[0.06] modern:data-[state=open]:bg-sol-text/[0.06]"}
    >
      {crest}
      <span data-cc-team-label className={`text-sol-text font-semibold truncate ${rail ? "flex-1" : "max-w-[120px]"}`}>{label}</span>
      <ChevronDown className="w-3.5 h-3.5 text-sol-text-muted" />
    </button>
  );
});

/**
 * The workspace picker. It switches the whole workspace (`useSwitchWorkspace`)
 * and by default shows the workspace the client is on. A surface whose data
 * answers for a team the server resolved (the integrations ledger, which falls
 * back to the home team when the client is on Personal) passes `value` so the
 * label names the team its content belongs to, and `teamsOnly` when Personal
 * is not a meaningful choice there.
 */
export function TeamSwitcher({
  value,
  teamsOnly = false,
  variant = "bar",
  isNarrow = false,
}: {
  value?: string | null;
  teamsOnly?: boolean;
  /** "rail": the header of the sidebar's workspace block. */
  variant?: "bar" | "rail";
  isNarrow?: boolean;
} = {}) {
  const t = useT();
  const router = useRouter();
  const { user } = useCurrentUser();
  const teams = useInboxStore((s) => s.teams);
  const switchWorkspace = useSwitchWorkspace();
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id) as Id<"teams"> | undefined;
  const [inviteOpen, setInviteOpen] = useState(false);

  if (!user) {
    return null;
  }

  const shownTeamId = value === undefined ? activeTeamId : (value ?? undefined);
  const activeTeam = teams?.find(t => t?._id === shownTeamId);
  // Invite targets the ACTIVE team; only its admins see the item.
  // A just-created team carries an optimistic stub id until the server row
  // lands; inviting against it would 404 (or fall back to the previous team).
  const canInvite = !!activeTeam && activeTeam.role === "admin" && isConvexId(String(activeTeam._id));

  const handleTeamChange = (teamId: Id<"teams"> | null) => void switchWorkspace(teamId);

  if (!teams || teams.length === 0) {
    return (
      <button
        onClick={() => router.push("/settings/team/create")}
        className="flex items-center gap-1.5 px-2 py-1 rounded-md hover:bg-sol-bg-highlight transition-colors text-sm text-sol-cyan"
      >
        <Plus className="w-4 h-4" />
        <span className="font-medium">{t("Create Team")}</span>
      </button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <TeamSwitcherButton
          team={activeTeam}
          label={activeTeam?.name || (teamsOnly ? t("Choose a team") : t("Personal"))}
          variant={variant}
          isNarrow={isNarrow}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side={variant === "rail" && isNarrow ? "right" : "bottom"} className="w-80 bg-sol-bg border-sol-border p-1">
        <DropdownMenuLabel className="text-sol-text-muted text-xs px-2 pt-1.5 pb-1">{teamsOnly ? t("Team") : t("Workspace")}</DropdownMenuLabel>
        {!teamsOnly && (
          <WorkspaceRow
            selected={!shownTeamId}
            icon={<span className="flex h-6 w-6 items-center justify-center rounded bg-sol-bg-alt"><User className="w-3.5 h-3.5 text-sol-text-muted" /></span>}
            name={t("Personal")}
            detail={t("Just you")}
            onSelect={() => handleTeamChange(null)}
          />
        )}
        {teams.map((team) => {
          if (!team) return null;
          const members = (team as any).member_count as number | undefined;
          return (
            <WorkspaceRow
              key={team._id}
              selected={shownTeamId === team._id}
              icon={<TeamCrest icon={team.icon} color={team.icon_color} size="sm" className="w-6 h-6 rounded" />}
              name={team.name}
              detail={members ? t("{count, plural, one {# member} other {# members}}", { count: members }) : ""}
              onSelect={() => handleTeamChange(team._id)}
            />
          );
        })}
        <DropdownMenuSeparator className="bg-sol-border/60" />
        <div className="flex items-center gap-1 px-1 py-0.5">
          <DropdownMenuItem
            onClick={() => router.push("/settings/team/create")}
            className="flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer text-xs text-sol-cyan hover:bg-sol-bg-highlight"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t("Create team")}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => router.push("/settings/team/join")}
            className="flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer text-xs text-sol-text-muted hover:bg-sol-bg-highlight"
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>{t("Join team")}</span>
          </DropdownMenuItem>
          {canInvite && (
            <DropdownMenuItem
              onClick={() => setInviteOpen(true)}
              className="flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer text-xs text-sol-text-muted hover:bg-sol-bg-highlight"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span className="truncate">{t("Invite")}</span>
            </DropdownMenuItem>
          )}
        </div>
      </DropdownMenuContent>
      {canInvite && (
        <Suspense fallback={null}>
          <InviteModal teamId={activeTeam._id} open={inviteOpen} onOpenChange={setInviteOpen} />
        </Suspense>
      )}
    </DropdownMenu>
  );
}

/** One workspace in the picker: its mark, name and who is in it. */
function WorkspaceRow({ selected, icon, name, detail, onSelect }: {
  selected: boolean;
  icon: ReactNode;
  name: string;
  detail: string;
  onSelect: () => void;
}) {
  return (
    <DropdownMenuItem
      onClick={onSelect}
      data-selected={selected || undefined}
      className="flex items-center gap-2.5 px-2 py-1.5 cursor-pointer text-sol-text hover:bg-sol-bg-highlight data-[selected]:bg-sol-bg-alt"
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className={`truncate ${selected ? "font-medium" : ""}`}>{name}</span>
        {detail && <span className="truncate text-meta text-sol-text-dim">{detail}</span>}
      </span>
      {selected && <Check className="w-4 h-4 shrink-0 text-sol-cyan" />}
    </DropdownMenuItem>
  );
}
