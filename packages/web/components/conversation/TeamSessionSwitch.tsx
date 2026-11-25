"use client";

// Who a new session is for, chosen before it starts. Private: only you, locked
// so no folder rule can share it later. Shared: yours, and the folder's sharing
// rule shows it to the team. Team (team sessions spec): the team owns it, so it
// sits in everyone's inbox and anyone on the team answers it. The pick is
// local to the not-yet-started session (setStubTeam) until the first send
// folds it into the create (createSessionFromStub → createSession).
//
// It names the team the session will land on, which its folder decides
// (sessionVisibilityPreview.creationTeam, the resolves createSession runs),
// and offers only the choices that change something there: Shared where the
// folder would share, Team where that team has Team sessions on. With neither,
// a new session is already private and the switch is not drawn.
import { Lock, Eye, Users } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore, type StubAudience } from "../../store/inboxStore";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";

type Choice = "private" | "shared" | "team";

export function TeamSessionSwitch({ conversationId }: { conversationId: string }) {
  const sig = useInboxStore((s) => {
    const row: any = (s.sessions as any)?.[conversationId] ?? (s.conversations as any)?.[conversationId];
    return [row?._team ?? "", row?.git_root || row?.project_path || ""].join("\u0001");
  });
  const setStubTeam = useInboxStore((s) => s.setStubTeam);
  const [stored, path] = sig.split("\u0001");
  const destination = useQueryNoThrow(api.sessionVisibilityPreview.creationTeam, { path: path || undefined }).data;
  if (!destination || !(destination.shared || destination.team_sessions)) return null;
  const choices: Choice[] = ["private", ...(destination.shared ? ["shared" as const] : []), ...(destination.team_sessions ? ["team" as const] : [])];
  const pick: Choice = stored === "team" && destination.team_sessions ? "team"
    : stored === "private" || !destination.shared ? "private"
    : "shared";
  const audience: Record<Choice, StubAudience> = { private: "private", shared: "mine", team: "team" };
  const label: Record<Choice, string> = { private: "Private", shared: "Shared", team: "Team" };
  const Icon = { private: Lock, shared: Eye, team: Users }[pick];
  const reach = { private: "Only you", shared: `Visible to ${destination.team_name}`, team: `Everyone on ${destination.team_name}` }[pick];
  const seg = (active: boolean) =>
    `px-1.5 py-px rounded-full text-meta transition-colors ${active ? "bg-sol-bg text-sol-text-muted" : "text-sol-text-dim/70 hover:text-sol-text-muted"}`;
  return (
    <span data-team-session-switch={pick} className="ml-2 inline-flex items-center gap-1.5 text-sol-text-dim">
      <span role="radiogroup" aria-label="Who this session is for" className="inline-flex items-center rounded-full p-px border border-sol-border/30">
        {choices.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={pick === c} onClick={() => setStubTeam(conversationId, audience[c])} className={seg(pick === c)}>
            {label[c]}
          </button>
        ))}
      </span>
      <span className="inline-flex items-center gap-1 text-meta">
        <Icon className="w-3 h-3" />{reach}
      </span>
    </span>
  );
}
