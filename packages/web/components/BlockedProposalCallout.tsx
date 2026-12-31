"use client";

import { Zap } from "lucide-react";
import { describeDecision, type RecoveryDecision } from "@codecast/shared/contracts";
import { useT } from "../hooks/useI18n";
import type { BlockedLane } from "../lib/blockedLanes";

/** The pending account-switch ask rendered inside BlockedSessionsBanner.
 *  Renders whenever a proposal is open, even when the recommended account is
 *  not saved on the machines running these sessions: the question is still the
 *  reason they are parked, and silence there is how an ask goes unanswered. */
export function BlockedProposalCallout({
  proposal,
  proposedLane,
  proposalKey,
  usingProposal,
  busy,
  onPickAccount,
}: {
  proposal: RecoveryDecision;
  proposedLane?: BlockedLane;
  proposalKey: string | null;
  usingProposal: boolean;
  busy: boolean;
  onPickAccount: (lane: BlockedLane, key: string) => void;
}) {
  const t = useT();
  return (
    <div className="flex items-start gap-2 border-t border-sol-border/35 bg-sol-yellow/[0.08] px-2.5 py-2 text-meta leading-snug text-sol-text">
      <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sol-yellow" />
      <div className="min-w-0">
        <span className="font-semibold">{t("Switch accounts?")}</span> {describeDecision(proposal)}
        {!proposedLane ? (
          <span className="ml-1.5 text-meta text-sol-text-dim">
            {proposal.target_email ?? proposal.target_name} is not saved on the machines running these sessions — pick
            another account below, or save it there once.
          </span>
        ) : usingProposal ? !proposedLane.cannotStay && (
          <button
            type="button"
            onClick={() => onPickAccount(proposedLane, "")}
            disabled={busy}
            className="ml-1.5 text-meta text-sol-text-dim underline decoration-dotted hover:text-sol-text disabled:opacity-60"
            title="Continue the sessions on the account their machines run now, without switching"
          >
            stay on {proposedLane.fleetEmails.length === 1 ? proposedLane.fleetEmails[0] : "the current accounts"}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onPickAccount(proposedLane, proposalKey!)}
            disabled={busy}
            className="ml-1.5 text-meta text-sol-text-dim underline decoration-dotted hover:text-sol-text disabled:opacity-60"
          >
            use {proposal.target_email ?? proposal.target_name}
          </button>
        )}
      </div>
    </div>
  );
}
