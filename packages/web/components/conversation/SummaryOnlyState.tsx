import { Check } from "lucide-react";
import { Button } from "../ui/button";
import { useInboxStore } from "../../store/inboxStore";

type SummaryConversation = {
  _id: string;
  subtitle?: string | null;
  idle_summary?: string | null;
  read_request?: "requested" | "denied" | null;
  user?: { name?: string | null } | null;
};

/** A teammate's session shared with this team as a summary: what it was
 *  about, in place of a transcript the server does not send, and the way to
 *  ask the person running it for the rest. */
export function SummaryOnlyState({ conversation }: { conversation: SummaryConversation }) {
  const requestReadAccess = useInboxStore((s) => s.requestReadAccess);
  const about = conversation.idle_summary || conversation.subtitle;
  const owner = conversation.user?.name;
  const asked = conversation.read_request === "requested";
  return (
    <div className="max-w-xl w-full px-6 flex flex-col items-center gap-2 text-center">
      <span className="text-xs uppercase tracking-wide text-sol-text-dim">Shared as summary{owner ? ` by ${owner}` : ""}</span>
      {about && <p className="text-sm text-sol-text">{about}</p>}
      <Button
        className="mt-3"
        size="sm"
        variant={asked ? "outline" : "default"}
        disabled={asked}
        onClick={() => requestReadAccess(String(conversation._id))}
      >
        {asked && <Check />}
        {asked ? "Requested" : "Request access"}
      </Button>
      {conversation.read_request === "denied" && <span className="text-xs text-sol-text-dim">{owner || "The owner"} declined</span>}
    </div>
  );
}
