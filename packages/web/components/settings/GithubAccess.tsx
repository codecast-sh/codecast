"use client";
// The GitHub connect step. Sign-in and linking ask GitHub for the basic profile
// only; the features that act as the person on GitHub (reviews, `cast pr`, PR
// comments, org sync) need `repo`, and joining a team by org membership needs
// `read:org`. Where one of those is turned on, this offers the grant: a press
// opens the shared review (what it hands over, how to undo it), and confirming
// sends the person to GitHub in this tab. The callback comes back with
// `?github=connected` or `?github=failed&reason=<code>`.
import { useState } from "react";
import { useAction } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { githubConnectOffer, type GithubNeed } from "@codecast/shared/contracts/githubScopes";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { githubConnectLedger } from "../consequential/githubConnectLedger";
import { useConnectGesture } from "../../lib/integrations";
import { CONNECTOR_FAILED } from "@codecast/shared/contracts/connectorReasons";
import { Button, buttonVariants } from "../ui/button";

type GithubUser = { github_id?: string | null; github_username?: string | null; github_scopes?: readonly string[] | null };

/**
 * The control for one need on one page: the connect button when GitHub is linked but the token lacks the
 * scope, a link to Settings > Accounts (which owns linking) when GitHub is not linked yet, and nothing when
 * the token already holds it. `returnTo` is the page the callback lands on.
 */
export function GithubConnectControl({
  user, need, returnTo, label,
}: {
  user: GithubUser | null | undefined;
  need: GithubNeed;
  returnTo: "/settings/accounts" | "/settings/team";
  label: string;
}) {
  const getUrl = useAction(api.githubApi.connectGithubUrl);
  const { busy, error, attempt, openMinted } = useConnectGesture();
  const [reviewing, setReviewing] = useState(false);
  const offer = githubConnectOffer(user, need);
  if (offer === null) return null;
  if (offer === "link") {
    return (
      <a
        href="/settings/accounts"
        data-github-link
        className="rounded-md border border-sol-border px-2.5 py-1 text-[12px] text-sol-text hover:bg-sol-bg-alt transition-colors"
      >
        Connect GitHub
      </a>
    );
  }
  const go = () => {
    setReviewing(false);
    void attempt(
      () => openMinted(() => getUrl({ return_to: returnTo }), CONNECTOR_FAILED, { sameTab: true }),
      CONNECTOR_FAILED,
    );
  };
  return (
    <>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => setReviewing(true)} data-github-connect={need}>
        {busy ? "Opening GitHub..." : label}
      </Button>
      {error && <span className="text-meta text-sol-red">{error}</span>}
      {reviewing && (
        <SwitchReview
          ledger={githubConnectLedger({ login: user?.github_username, need })}
          onClose={() => setReviewing(false)}
          onConfirm={go}
        />
      )}
    </>
  );
}

/**
 * For a person who already holds repo access: the way to approve more organizations. GitHub keeps that on its
 * authorized apps page, which is not ours, so it opens in a new tab.
 */
export function GithubReviewAccessLink() {
  return (
    <a
      href="https://github.com/settings/applications"
      target="_blank"
      rel="noopener noreferrer"
      data-github-review-access
      title="Approve more organizations, or revoke access, on GitHub"
      className={buttonVariants({ variant: "outline", size: "sm" })}
    >
      Review access on GitHub
    </a>
  );
}
