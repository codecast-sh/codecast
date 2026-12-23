"use client";
// Teams already on codecast at the person's work domain (convex/teamDiscovery),
// shown above "Start your team" so a coworker's team is one press away instead
// of a second team being made beside it. Asking sends the admins a request.
// An address not yet proven gets the emailed code first, and a domain with no
// team open to it says so. That line speaks only of teams open to join: a team
// whose admin has not opened it is never hinted at.
import { useState } from "react";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { Users } from "lucide-react";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { WorkEmailProof } from "../team/WorkEmailProof";

type Found = FunctionReturnType<typeof api.teamDiscovery.teamsForMyDomain>;

/** `found` is teamsForMyDomain's answer, undefined while there is none. */
export function DomainTeams({ domain, found }: { domain: string | null | undefined; found: Found | undefined }) {
  const t = useT();
  const inTeam = useInboxStore((s) => (s.teams ?? []).length > 0);
  const requestToJoin = useMutation(api.teamDiscovery.requestToJoin);
  const [asking, setAsking] = useState<string | null>(null);
  const [asked, setAsked] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");

  const open = (found?.teams ?? []).filter((team) => team.request !== "declined");
  if (!found?.needs_proof && open.length === 0) {
    // Null is the server's "none open to you". Undefined is still loading or
    // failed, a list of declined asks is not empty, and a person already in a
    // team was let in: none of those may claim there is no team.
    if (found !== null || !domain || inTeam) return null;
    return (
      <p className="text-sm text-sol-text-dim" data-domain-teams>
        {t("No team at @{domain} is open to join yet.", { domain })}
      </p>
    );
  }

  const ask = (id: Id<"teams">) => {
    setError("");
    setAsking(id);
    requestToJoin({ team_id: id })
      .then(() => setAsked((s) => new Set(s).add(id)))
      .catch((err) => setError(humanizeConvexError(err)))
      .finally(() => setAsking(null));
  };

  return (
    <div className="space-y-2" data-domain-teams>
      {found?.needs_proof && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-sol-border bg-sol-bg-alt/40 px-4 py-3">
          <WorkEmailProof domain={found.domain} />
        </div>
      )}
      {open.map((team) => {
        const pending = team.request === "pending" || asked.has(team._id);
        return (
          <div key={team._id} className="flex items-center gap-3 rounded-xl border border-sol-border bg-sol-bg-alt/40 px-4 py-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sol-violet/15 text-sol-violet">
              <Users className="h-4 w-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-sol-text">{team.name}</span>
              <span className="block text-xs text-sol-text-dim">
                <span className="tabular-nums">{team.member_count}</span> from @{found?.domain}
              </span>
            </span>
            {pending ? (
              <span className="text-xs text-sol-text-muted">Asked</span>
            ) : (
              <button
                type="button"
                onClick={() => ask(team._id)}
                disabled={asking === team._id}
                className="tf-ghost h-8 rounded-md border border-sol-border px-3 text-sm text-sol-text hover:bg-sol-bg-alt disabled:opacity-50"
              >
                {asking === team._id ? "Asking…" : "Ask to join"}
              </button>
            )}
          </div>
        );
      })}
      {error && <p className="text-xs text-sol-red">{error}</p>}
      <div className="flex items-center gap-3 pt-2 text-xs text-sol-text-dim">
        <span className="h-px flex-1 bg-sol-border/60" />
        or start a new one
        <span className="h-px flex-1 bg-sol-border/60" />
      </div>
    </div>
  );
}
