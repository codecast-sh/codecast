import { useSyncTeamMembers } from "../../../hooks/useSyncTeamMembers";
import { teamMembersOf } from "../../../lib/activeTeam";
import { useMemo, useState } from "react";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useRouter } from "next/navigation";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { toast } from "sonner";
import { AvatarImg } from "../../../lib/avatarCache";
import { Input } from "../../../components/ui/input";
import { Button } from "../../../components/ui/button";
import { InviteModal } from "../../../components/InviteModal";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useInboxStore } from "../../../store/inboxStore";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { TEAM_ICONS, TEAM_COLORS, type TeamIconName, type TeamColorName } from "../../../components/TeamIcon";
import { TeamIdentityPicker, type TeamIdentity } from "../../../components/team/TeamIdentityPicker";
import { TeamTaskStatusEditor } from "../../../components/settings/TeamTaskStatusEditor";
import { TeamFeaturesEditor } from "../../../components/settings/TeamFeaturesEditor";
import { ManagedDevicesLink } from "../../../components/settings/ManagedDevicesEditor";
import { AccessLogLink } from "../../../components/settings/AccessLogPanel";
import { TeamReadKeys } from "../../../components/settings/TeamReadKeys";
import { TeamTemplateLearning } from "../../../components/settings/TeamTemplateLearning";
import { TeamModelBudget } from "../../../components/settings/TeamModelBudget";
import { TeamDomainAccess } from "../../../components/settings/TeamDomainAccess";
import { TeamAppsPolicy } from "../../../components/installedApps/TeamAppsPolicy";
import { TeamRecordHuddles } from "../../../components/settings/TeamRecordHuddles";
import { CircleCheck, Github, Users } from "lucide-react";
import { SelectBox } from "../../../components/ui/select-box";
import {
  SettingsField, SettingsPanel, SettingsSection, SettingsRow,
} from "../../../components/settings/ui";
import { TeamMachines } from "../../../components/settings/TeamMachines";
import { WorkingDaysPicker } from "../../../components/settings/WorkingDaysPicker";
import { TeamWorkspaceAgent } from "../../../components/settings/TeamWorkspaceAgent";
import { SwitchReview } from "../../../components/consequential/ConsequentialSwitch";
import { deleteTeamLedger, destroyTeamLedger, regulatedTeam } from "../../../components/consequential/deletionLedgers";
import { orgInviteLedger } from "../../../components/consequential/orgInviteLedger";
import { teamDeleteFallback } from "../../../lib/teamDeleteFallback";
import { clearSettingsAnchor, peekSettingsAnchor } from "../../../lib/settingsSections";
import { useQueryNoThrow } from "../../../hooks/useQueryNoThrow";
import { useStoredQuery } from "../../../hooks/useStoredQuery";
import { modernPill } from "../../../components/ui/modernLook";
import { GithubConnectControl } from "../../../components/settings/GithubAccess";
import { useGithubConnectReturn } from "../../../lib/githubConnectReturn";
import { githubConnectOffer } from "@codecast/shared/contracts/githubScopes";

export default function TeamPage() {
  const router = useRouter();
  // Store-backed read: a populated cache paints the panel synchronously
  // instead of blanking it for the getCurrentUser round trip.
  const { user } = useCurrentUser();
  useGithubConnectReturn(toast.error);
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id) as Id<"teams"> | undefined;
  const effectiveTeamId = activeTeamId;
  const team = useInboxStore((s) => s.teams.find((t) => t?._id === effectiveTeamId));
  // Team settings and membership paint from the store at once and reach the
  // server through its dispatch, like createTeam and deleteTeam.
  const removeTeamMember = useInboxStore((s) => s.removeTeamMember);
  const renameTeam = useInboxStore((s) => s.renameTeam);
  const setTeamMemberRole = useInboxStore((s) => s.setTeamMemberRole);
  const setTeamMemberWorkingDays = useInboxStore((s) => s.setTeamMemberWorkingDays);
  const syncGithubOrg = useAction(api.teams.syncGithubOrg);
  const updateTeamIcon = useInboxStore((s) => s.updateTeamIcon);
  // The roster's one home is the store's teamMembers, which the role and
  // remove actions above write, so the list shows their result at once.
  const roster = useInboxStore(teamMembersOf);
  const teamMembers = roster.length ? roster : undefined;
  const { error: membersError } = useSyncTeamMembers(activeTeamId);
  // Nothing cached and the roster query failed: no count is known, so none
  // is claimed.
  const membersUnknown = teamMembers === undefined && !!membersError;

  const [teamName, setTeamName] = useState("");
  const [isEditingTeamName, setIsEditingTeamName] = useState(false);
  const [isSavingTeamName, setIsSavingTeamName] = useState(false);
  const [isSavingIcon, setIsSavingIcon] = useState(false);
  const [memberToRemove, setMemberToRemove] = useState<Id<"users"> | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const teams = useInboxStore((s) => s.teams);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // The team this panel just deleted, held so the panel says so instead of
  // silently showing the team the workspace moved to. Shown only while the
  // store agrees the team is gone: a refused delete puts the row back.
  const [deleted, setDeleted] = useState<{ id: string; name: string; members: number | undefined; landsIn: string; permanent: boolean } | null>(null);
  // A link to #delete-team (the palette's "Delete team") opens the review once.
  const [deleteAnchor, setDeleteAnchor] = useState(() => (peekSettingsAnchor() ?? (typeof window === "undefined" ? "" : window.location.hash)) === "#delete-team");
  // A regulated team's delete takes its data with it, for good (regulatedDeletion.destroyTeam).
  const regulated = !!regulatedTeam(team ? [team] : [], team?._id);
  const destroyPreview = useQueryNoThrow(api.regulatedDeletion.destroyPreview, deleteOpen && regulated && effectiveTeamId ? { team_id: effectiveTeamId } : "skip").data;
  // The team page is the one place an admin reads an address a member hides: it comes from its own query, not the roster.
  const pageEmails = useStoredQuery(api.teamDiscovery.teamPageEmails, effectiveTeamId ? { team_id: effectiveTeamId } : "skip").data;
  const emailById = useMemo(() => new Map((pageEmails ?? []).map((r) => [String(r.user_id), r.email])), [pageEmails]);
  const emailOf = (m: { _id: unknown; email?: string | null }) => emailById.get(String(m._id)) ?? m.email ?? undefined;
  const [roleChangeInProgress, setRoleChangeInProgress] = useState<Id<"users"> | null>(null);
  const [githubOrgName, setGithubOrgName] = useState("");
  const [isSyncingGithub, setIsSyncingGithub] = useState(false);
  const [reviewingOrgInvite, setReviewingOrgInvite] = useState(false);
  const [syncResult, setSyncResult] = useState<{ invited: any[]; skipped: Array<{ github_username: string; reason: string }>; total: number } | null>(null);

  // The dialog belongs to one team. If the active team changes underneath it
  // (the delete landed from another window, or the workspace was switched),
  // it must not stay open and re-aim at whichever team is now active.
  const dialogTeamId = team?._id;
  useWatchEffect(() => {
    setDeleteOpen(false);
    setReviewingOrgInvite(false);
  }, [dialogTeamId]);
  useWatchEffect(() => {
    if (!deleteAnchor || !dialogTeamId) return;
    clearSettingsAnchor();
    setDeleteAnchor(false);
    setDeleteOpen(true);
  }, [deleteAnchor, dialogTeamId]);
  const deletedGone = !!deleted && !(teams ?? []).some((t: any) => String(t?._id) === deleted.id);

  if (!user) {
    return null;
  }

  const handleSaveTeamName = async () => {
    if (!user._id || !effectiveTeamId || !teamName.trim()) return;
    setIsSavingTeamName(true);
    try {
      await renameTeam(effectiveTeamId, teamName.trim());
      setIsEditingTeamName(false);
      setTeamName("");
    } finally {
      setIsSavingTeamName(false);
    }
  };

  const identity: TeamIdentity = {
    icon: (TEAM_ICONS as readonly string[]).includes(team?.icon ?? "") ? (team!.icon as TeamIconName) : TEAM_ICONS[0],
    color: (TEAM_COLORS as readonly string[]).includes(team?.icon_color ?? "") ? (team!.icon_color as TeamColorName) : TEAM_COLORS[0],
  };

  const handleIdentityChange = async (next: TeamIdentity) => {
    if (!effectiveTeamId || isSavingIcon) return;
    const patch = {
      ...(next.icon !== identity.icon ? { icon: next.icon } : {}),
      ...(next.color !== identity.color ? { icon_color: next.color } : {}),
    };
    if (!Object.keys(patch).length) return;
    setIsSavingIcon(true);
    try {
      await updateTeamIcon(effectiveTeamId, patch);
    } finally {
      setIsSavingIcon(false);
    }
  };

  const handleRemoveMember = async () => {
    if (!memberToRemove || !user._id || !effectiveTeamId) return;
    setIsRemoving(true);
    try {
      await removeTeamMember(effectiveTeamId, memberToRemove);
      setMemberToRemove(null);
    } finally {
      setIsRemoving(false);
    }
  };

  // Leaving is the member's own choice, so it needs no admin. The server
  // refuses the last admin and the last person, and the toast says why; the
  // store has already put the team back by then.
  const handleLeaveTeam = async () => {
    if (!effectiveTeamId || !team) return;
    const name = team.name;
    setIsLeaving(true);
    try {
      await useInboxStore.getState().leaveTeam(String(effectiveTeamId));
      setLeaveOpen(false);
      toast.success(`You left ${name}`);
    } catch (error: any) {
      toast.error(error?.message?.replace(/^.*Uncaught (Convex)?Error: /, "") || "Could not leave the team");
    } finally {
      setIsLeaving(false);
    }
  };

  // Accounts only: the roster also carries synthetic identities (Slack shadow
  // people, role bots) that chat mentions need but that have no login, so no
  // seat to manage here. An agent account with its own login stays.
  const people = (teamMembers ?? []).filter(
    (m): m is NonNullable<typeof m> => !!m && !(m.is_bot && m.bot_kind),
  );
  const memberCount = people.length;
  const landsIn = effectiveTeamId ? teamDeleteFallback(teams as any[], String(effectiveTeamId))?.name ?? "Personal" : "Personal";

  // The review asks for the team's exact name: two teams can look alike in
  // the switcher, but only one has this name. The store removes the team and
  // moves the workspace in the same tick, so the result shows at once; a
  // refused delete puts both back and says why.
  const handleDeleteTeam = () => {
    if (!effectiveTeamId || !team) return;
    const id = String(effectiveTeamId);
    const name = team.name;
    setDeleteOpen(false);
    setDeleted({ id, name, members: membersUnknown ? undefined : memberCount, landsIn, permanent: regulated });
    // The toast is the server's word that it is done, and it outlives the
    // panel: a first-run account left with no team is sent to setup.
    useInboxStore.getState().deleteTeam(id, name, regulated ? { permanent: true } : undefined).then(
      () => toast.success(regulated ? `Deleting ${name} and all its data` : `Deleted ${name}`),
      (error: any) => {
        setDeleted(null);
        toast.error(error?.message?.replace(/^.*Uncaught (Convex)?Error: /, "") || "Could not delete the team");
      },
    );
  };

  const handleRoleChange = async (memberId: Id<"users">, newRole: "member" | "admin") => {
    if (!user._id || !effectiveTeamId) return;
    setRoleChangeInProgress(memberId);
    try {
      await setTeamMemberRole(effectiveTeamId, memberId, newRole);
    } finally {
      setRoleChangeInProgress(null);
    }
  };

  const handleSyncGithubOrg = async () => {
    setReviewingOrgInvite(false);
    if (!user._id || !effectiveTeamId || !githubOrgName.trim()) return;
    setIsSyncingGithub(true);
    setSyncResult(null);
    try {
      const result = await syncGithubOrg({
        requesting_user_id: user._id,
        org_name: githubOrgName.trim(),
        team_id: effectiveTeamId,
      });
      setSyncResult(result);
      setGithubOrgName("");
    } catch (error: any) {
      toast.error(`Failed to sync GitHub org: ${error.message}`);
    } finally {
      setIsSyncingGithub(false);
    }
  };

  const getRelativeTime = (timestamp: number | undefined) => {
    if (!timestamp) return "Never";
    const now = Date.now();
    const diff = now - timestamp;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return "Just now";
    if (minutes === 1) return "1 minute ago";
    if (minutes < 60) return `${minutes} minutes ago`;
    if (hours === 1) return "1 hour ago";
    if (hours < 24) return `${hours} hours ago`;
    if (days === 1) return "1 day ago";
    return `${days} days ago`;
  };

  const getMemberDaemonStatus = (timestamp: number | undefined) => {
    if (!timestamp) return { status: "offline", text: "Never connected" };
    const diff = Date.now() - timestamp;
    if (diff < 60000) return { status: "online", text: "Online" };
    if (diff < 300000) return { status: "recent", text: getRelativeTime(timestamp) };
    return { status: "offline", text: getRelativeTime(timestamp) };
  };

  const isAdmin = team?.role === "admin";
  const goTo = (path: string) => {
    useInboxStore.getState().closeSettingsModal();
    router.push(path);
  };

  if (deleted && deletedGone) {
    const stay = deleted.landsIn !== "Personal";
    return (
      <SettingsPanel>
        <div data-team-deleted={deleted.name}>
        <SettingsSection title="Team" icon={Users}>
          <SettingsRow
            icon={CircleCheck}
            className="[&_svg]:text-sol-green"
            label={<span className="font-medium">{deleted.name} deleted</span>}
          />
          {deleted.members !== undefined && (
            <SettingsRow label="Members">{`${deleted.members} lost access`}</SettingsRow>
          )}
          {deleted.permanent && <SettingsRow label="Data">Deleting for good</SettingsRow>}
          <SettingsRow label="You're in">{deleted.landsIn}</SettingsRow>
          <div className="flex justify-end gap-2 px-4 py-3 sm:px-5">
            {stay && (
              <Button size="sm" variant="outline" onClick={() => setDeleted(null)} data-team-deleted-next>
                {deleted.landsIn} settings
              </Button>
            )}
            <Button size="sm" variant="cyan" onClick={() => useInboxStore.getState().closeSettingsModal()} data-team-deleted-done>
              Done
            </Button>
          </div>
        </SettingsSection>
        </div>
      </SettingsPanel>
    );
  }

  if (!effectiveTeamId || !team) {
    return (
      <SettingsPanel>
        <SettingsSection title="Team" icon={Users} padded>
          <div className="flex flex-col items-center gap-4 py-6 text-center">
            <p className="max-w-prose text-sm text-sol-text-muted">
              You are not part of a team yet. Create one to work with your teammates, or join one you were invited to.
            </p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                onClick={() => goTo("/settings/team/create")}
                variant="cyan"
              >
                Create a team
              </Button>
              <Button size="sm" variant="outline" onClick={() => goTo("/settings/team/join")}>
                Join a team
              </Button>
            </div>
          </div>
        </SettingsSection>
      </SettingsPanel>
    );
  }

  return (
    <SettingsPanel>
      <SettingsSection
        title="Team"
        icon={Users}
        actions={
          isAdmin ? (
            <InviteModal
              teamId={effectiveTeamId}
              trigger={
                <Button variant="outline" size="sm" className="border-sol-cyan text-sol-cyan">
                  Invite
                </Button>
              }
            />
          ) : undefined
        }
      >
        <SettingsRow label="Team name">
          {isEditingTeamName ? (
            <div className="flex items-center gap-2">
              <Input
                value={teamName}
                onChange={(e) => setTeamName(e.target.value)}
                placeholder={team.name}
                className="h-8 w-48 bg-sol-bg border-sol-border text-sol-text"
                autoFocus
              />
              <Button
                size="sm"
                onClick={handleSaveTeamName}
                disabled={!teamName.trim() || isSavingTeamName}
                variant="cyan" className="h-8"
              >
                {isSavingTeamName ? "..." : "Save"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setIsEditingTeamName(false);
                  setTeamName("");
                }}
                className="h-8"
              >
                Cancel
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-sol-text">{team.name}</span>
              {isAdmin && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setIsEditingTeamName(true)}
                  className="h-6 px-2 text-xs text-sol-text-muted hover:text-sol-text"
                >
                  Edit
                </Button>
              )}
            </div>
          )}
        </SettingsRow>
        <TeamWorkspaceAgent teamId={String(effectiveTeamId)} isAdmin={isAdmin} />
        {isAdmin && (
          <SettingsField label="Team icon">
            <TeamIdentityPicker
              value={identity}
              onChange={handleIdentityChange}
              previewName={team.name}
              disabled={isSavingIcon}
            />
          </SettingsField>
        )}
        {isAdmin && (
          <SettingsRow label={regulated ? "Delete team and all data" : "Delete team"}>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setDeleteOpen(true)}
              className="border-sol-red/60 text-sol-red hover:bg-sol-red/10 hover:text-sol-red"
              data-delete-team
            >
              Delete…
            </Button>
          </SettingsRow>
        )}
        <SettingsRow label="Leave team">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLeaveOpen(true)}
            className="border-sol-red/60 text-sol-red hover:bg-sol-red/10 hover:text-sol-red"
            data-leave-team
          >
            Leave…
          </Button>
        </SettingsRow>
      </SettingsSection>

      {isAdmin && user.github_username && (
        <SettingsSection
          title="GitHub org sync"
          icon={Github}
          description="Email an invite to the members of a GitHub organization you own. Each person joins when they accept."
          actions={<GithubConnectControl user={user} need="read:org" returnTo="/settings/team" label="Allow org access" />}
        >
          <SettingsField
            label="Organization"
            htmlFor="github-org"
            hint={
              syncResult && (
                <span>
                  <span className="text-sol-text">
                    Invited {syncResult.invited.length} of {syncResult.total} members
                  </span>
                  {syncResult.skipped.length > 0 && (
                    <span>
                      {" · Skipped "}
                      {Object.entries(
                        syncResult.skipped.reduce<Record<string, number>>((n, s) => ({ ...n, [s.reason]: (n[s.reason] ?? 0) + 1 }), {}),
                      ).map(([reason, count]) => `${count} (${reason})`).join(", ")}
                    </span>
                  )}
                </span>
              )
            }
          >
            <div className="flex items-center gap-2">
              <Input
                id="github-org"
                value={githubOrgName}
                onChange={(e) => setGithubOrgName(e.target.value)}
                placeholder="org-name"
                className="w-64 bg-sol-bg border-sol-border text-sol-text"
                disabled={isSyncingGithub}
              />
              <Button
                onClick={() => setReviewingOrgInvite(true)}
                disabled={!githubOrgName.trim() || isSyncingGithub || githubConnectOffer(user, "read:org") !== null}
                size="sm"
                variant="cyan"
              >
                {isSyncingGithub ? "Inviting..." : "Invite members"}
              </Button>
            </div>
            {reviewingOrgInvite && (
              <SwitchReview
                ledger={orgInviteLedger({ org: githubOrgName.trim(), team: team.name })}
                onClose={() => setReviewingOrgInvite(false)}
                onConfirm={handleSyncGithubOrg}
              />
            )}
          </SettingsField>
        </SettingsSection>
      )}

      <SettingsSection
        title="Members"
        icon={Users}
        actions={
          <span className="text-xs text-sol-text-muted">
            {membersUnknown ? "Could not load members" : `${memberCount} member${memberCount !== 1 ? "s" : ""}`}
          </span>
        }
      >
        {membersUnknown && (
          <div className="px-4 py-3 text-xs text-sol-text-muted sm:px-5">The member list could not be loaded.</div>
        )}
        {people.map((member) => {
          const daemonStatus = getMemberDaemonStatus(member.daemon_last_seen);
          return (
            <div key={member._id} className="flex items-center justify-between gap-4 px-4 py-3 sm:px-5">
              <div className="flex min-w-0 items-center gap-3">
                <div className="relative shrink-0">
                  <AvatarImg
                    src={member.github_avatar_url}
                    alt={member.name || "User avatar"}
                    className="w-10 h-10 rounded-full"
                    fallback={
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-sol-bg-highlight text-sm font-semibold text-sol-text">
                        {member.name?.[0]?.toUpperCase() || emailOf(member)?.[0]?.toUpperCase() || "?"}
                      </div>
                    }
                  />
                  <div className={`absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 border-sol-bg ${
                    daemonStatus.status === "online" ? "bg-sol-green" :
                    daemonStatus.status === "recent" ? "bg-sol-yellow" : "bg-sol-text-dim"
                  }`} />
                </div>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-baseline text-sm font-medium text-sol-text">
                    <span className="truncate" title={member.name || undefined}>{member.name || "Unnamed"}</span>
                    {member._id === user._id && (
                      <span className="ml-2 shrink-0 text-xs text-sol-text-muted">(you)</span>
                    )}
                    {member.is_bot && (
                      <span className="ml-2 shrink-0 text-xs text-sol-text-muted">(agent)</span>
                    )}
                  </div>
                  <div className="truncate text-xs text-sol-text-muted">
                    {emailOf(member)}
                    {member.github_username && (
                      <>
                        {" • "}
                        <a
                          href={`https://github.com/${member.github_username}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-sol-cyan hover:underline"
                        >
                          @{member.github_username}
                        </a>
                      </>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {!member.is_bot && effectiveTeamId && (
                  <WorkingDaysPicker
                    days={member.working_days}
                    name={member.name || emailOf(member) || "member"}
                    editable={isAdmin || member._id === user._id}
                    onChange={(days) => setTeamMemberWorkingDays(effectiveTeamId, member._id, days)}
                  />
                )}
                <span className="text-xs text-sol-text-dim">{daemonStatus.text}</span>
                {isAdmin && member._id !== user._id ? (
                  <SelectBox
                    value={member.role}
                    onChange={(e) => handleRoleChange(member._id, e.target.value as "member" | "admin")}
                    disabled={roleChangeInProgress === member._id}
                    aria-label={`Role for ${member.name || emailOf(member) || "member"}`}
                    className={`font-medium ${member.role === "admin" ? "text-sol-cyan" : "text-sol-text-muted"}`}
                  >
                    <option value="member">member</option>
                    <option value="admin">admin</option>
                  </SelectBox>
                ) : (
                  <span className={`rounded-md px-2 py-1 text-xs font-medium ${
                    member.role === "admin"
                      ? "bg-sol-cyan/10 text-sol-cyan"
                      : "bg-sol-bg-highlight/20 text-sol-text-muted"
                  } ${modernPill({ tone: member.role === "admin" ? "cyan" : "neutral" })}`}>
                    {member.role}
                  </span>
                )}
                {isAdmin && member._id !== user._id && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setMemberToRemove(member._id)}
                    className="h-7 px-2 text-sol-red hover:bg-sol-red/10"
                  >
                    Remove
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </SettingsSection>

      {isAdmin && effectiveTeamId && <TeamDomainAccess teamId={effectiveTeamId} />}

      {effectiveTeamId && <TeamMachines teamId={String(effectiveTeamId)} />}

      {effectiveTeamId && (
        <TeamFeaturesEditor teamId={effectiveTeamId} isAdmin={isAdmin} />
      )}

      {isAdmin && effectiveTeamId && <ManagedDevicesLink teamId={String(effectiveTeamId)} />}
      {isAdmin && effectiveTeamId && <AccessLogLink teamId={String(effectiveTeamId)} />}
      {isAdmin && effectiveTeamId && <TeamReadKeys key={String(effectiveTeamId)} teamId={effectiveTeamId} teamName={team.name} />}

      {effectiveTeamId && <TeamTemplateLearning teamId={String(effectiveTeamId)} />}

      {effectiveTeamId && <TeamModelBudget teamId={effectiveTeamId} isAdmin={isAdmin} />}

      {effectiveTeamId && <TeamAppsPolicy teamId={String(effectiveTeamId)} teamName={team.name} isAdmin={isAdmin} />}

      {effectiveTeamId && <TeamRecordHuddles teamId={String(effectiveTeamId)} teamName={team.name} isAdmin={isAdmin} />}

      {effectiveTeamId && (
        <TeamTaskStatusEditor
          teamId={effectiveTeamId}
          configured={(team as any)?.task_statuses}
          isAdmin={isAdmin}
        />
      )}

      {deleteOpen && (
        <SwitchReview
          ledger={regulated
            ? destroyTeamLedger({ team: team.name, preview: destroyPreview })
            : deleteTeamLedger({ team: team.name, members: membersUnknown ? undefined : memberCount, landsIn, admin: isAdmin })}
          onClose={() => setDeleteOpen(false)}
          onConfirm={handleDeleteTeam}
        />
      )}

      <Dialog open={!!memberToRemove} onOpenChange={() => setMemberToRemove(null)}>
        <DialogContent className="bg-sol-bg border-sol-border">
          <DialogHeader>
            <DialogTitle className="text-sol-text">Remove team member</DialogTitle>
            <DialogDescription className="text-sol-text-muted">
              Are you sure you want to remove this member from the team? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setMemberToRemove(null)}
              disabled={isRemoving}
            >
              Cancel
            </Button>
            <Button
              onClick={handleRemoveMember}
              disabled={isRemoving}
              variant="red"
            >
              {isRemoving ? "Removing..." : "Remove member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={leaveOpen} onOpenChange={() => !isLeaving && setLeaveOpen(false)}>
        <DialogContent className="bg-sol-bg border-sol-border">
          <DialogHeader>
            <DialogTitle className="text-sol-text">Leave {team?.name ?? "this team"}?</DialogTitle>
            <DialogDescription className="text-sol-text-muted">
              Teammates and their agents stop reaching you here. Your folders stop sharing with the team,
              you leave its chat, and your logins on its machines are locked. Your own sessions stay yours.
              To come back, you need a new invite.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLeaveOpen(false)} disabled={isLeaving}>
              Cancel
            </Button>
            <Button onClick={handleLeaveTeam} disabled={isLeaving} variant="red">
              {isLeaving ? "Leaving..." : "Leave team"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPanel>
  );
}
