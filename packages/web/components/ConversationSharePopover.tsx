// The share popover for one conversation, wherever its header renders (the
// inbox page and the global session panel): the team level, who can open its
// one link, and that link.
import { useState } from "react";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useTeamShareActions } from "../hooks/useTeamShareActions";
import { useInboxStore } from "../store/inboxStore";
import { shareOrigin } from "../lib/utils";
import { SharePopover } from "./SharePopover";
import { policyTeamOf } from "@codecast/shared/contracts";
import { usePolicyRefusal } from "../lib/managedPolicy";
import { Switch } from "./ui/switch";
import { ClosedPicturesNote } from "./ClosedPicture";
import { HideFromTeamReview } from "./HideFromTeamReview";
import { MessageLinks } from "./MessageLinks";

export function ConversationSharePopover({ conversation, canManage }: { conversation: any; canManage: boolean }) {
  const convId = conversation._id as Id<"conversations">;
  const { shareWithTeam } = useTeamShareActions(convId);
  const [hiding, setHiding] = useState(false);
  const setShareLink = useInboxStore((s) => s.setShareLink);
  const teamSession = useInboxStore((s) => !!(s.sessions as any)?.[convId]?.team_session);
  const setGuestSuggestions = useInboxStore((s) => s.setGuestSuggestions);
  const pageUrl = `${shareOrigin()}/conversation/${convId}`;
  const policyRefusal = usePolicyRefusal("public_sharing_disabled", policyTeamOf("conversations", conversation));
  // The link that works for anyone must PRESENT the token (?share=): a bare
  // conversation id grants nothing to anonymous viewers or link unfurlers
  // (issue #27).
  const withToken = (token: string) => `${pageUrl}?share=${encodeURIComponent(token)}`;
  return (
    <>
    {hiding ? <HideFromTeamReview conversationId={convId} onClose={() => setHiding(false)} /> : null}
    <SharePopover
      teamSession={teamSession}
      canManage={canManage}
      isPrivate={conversation.is_private !== false}
      teamVisibility={conversation.team_visibility || conversation.effective_team_visibility}
      hasShareToken={!!conversation.share_token}
      hasTeam={!!conversation.team_id}
      teamId={conversation.team_id ?? null}
      onSetPrivate={() => setHiding(true)}
      onSetTeamVisibility={shareWithTeam}
      onGenerateShareLink={async () => {
        const token = conversation.share_token ?? crypto.randomUUID();
        setShareLink(convId, token);
        return withToken(token);
      }}
      onRevokeShareLink={async () => setShareLink(convId, null)}
      shareUrl={conversation.share_token ? withToken(conversation.share_token) : null}
      pageUrl={pageUrl}
      forwardLabel="session"
      openRefusal={policyRefusal}
      // The repo whose team mapping shared this session, so the popover can say why.
      sharedVia={conversation.auto_shared ? (conversation.git_root || conversation.project_path || null) : null}
      // Guests without an account can suggest messages; each one waits above
      // the owner's composer until they send it (convex guestSuggestions.ts).
      linkExtra={(close) => <>{conversation.share_token ? (
        <label className="flex items-center justify-between gap-3 pt-1 cursor-pointer">
          <span className="text-xs text-sol-text-secondary">Guests can suggest messages</span>
          <Switch
            checked={!!conversation.guest_suggestions}
            onCheckedChange={(on) => setGuestSuggestions(convId, on)}
            aria-label="Guests can suggest messages"
          />
        </label>
      ) : null}{conversation.share_token ? <ClosedPicturesNote conversationId={convId} /> : null}<MessageLinks conversationId={convId} onNavigate={close} /></>}
    />
    </>
  );
}
