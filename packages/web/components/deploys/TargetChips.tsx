"use client";
// The Deploys page's targets, one chip each (deploys.md DP12): how each stands and what waits there; a press opens it.
// The team's own plumbing (`internal = true` in deploy.toml) folds into one chip that wears the tone of whichever of
// them most needs a look.
import { useState } from "react";
import { Check, ChevronRight, CircleDashed, Loader2, Pause, X } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import type { ProofState, ServiceProof } from "../../lib/deploys/status";
import { foldLead, isGoing, productionOf, splitInternal, targetName, targetNow, targetTone, type DeployProductionRow, type DeployTargetRow, type TargetTone, type TeamDeployRow } from "../../lib/deploys/targets";

export function TargetChips({ targets, deploys, productions, proofs, picked, onFocus, named, onTarget }: {
  /** In display order (orderTargets). */
  targets: ReadonlyArray<DeployTargetRow>; deploys: ReadonlyArray<TeamDeployRow>; productions: ReadonlyArray<DeployProductionRow>; proofs: ReadonlyMap<string, ServiceProof>;
  /** The open target's id. */
  picked: string | null;
  /** Names of the targets a linked change is on: they are outlined, the rest dimmed. */
  onFocus: ReadonlySet<string>;
  /** Say each one's repository. */
  named: boolean; onTarget: (t: DeployTargetRow) => void;
}) {
  const t = useT();
  const { main, internal } = splitInternal(targets);
  // Opened by a press; until then, open while the target on screen or the linked change is one of them.
  const [opened, setOpened] = useState<boolean | null>(null);
  const open = opened ?? internal.some((x) => x._id === picked || onFocus.has(x.name));
  const chip = (x: DeployTargetRow) => {
    const n = targetNow(x, deploys);
    const tone = targetTone(x, n);
    const waiting = x.queue.known && !x.queue.reading ? x.queue.commits : 0;
    const pause = productionOf(productions, x)?.pause;
    const proof = proofs.get(`${x.repository}#${x.name}`) ?? null;
    return (
      <li key={x._id}>
        <button type="button" className="dpp-target" aria-current={picked === x._id ? "true" : undefined} data-tone={tone} data-paused={pause ? "" : undefined} data-focus-on={onFocus.has(x.name) ? "" : undefined} data-focus-off={onFocus.size && !onFocus.has(x.name) ? "" : undefined} onClick={() => onTarget(x)} title={[x.about, pause ? `paused by ${pause.by}` : targetWords(x, n, tone)].filter(Boolean).join("\n")} data-deploy-target={x.name}>
          {pause ? <Pause className="dpp-mark" aria-label="Paused" /> : <ToneMark tone={tone} asked={!!n.open && !isGoing(n.open)} />}
          <span className="dpp-target-name">{targetName(x)}{named ? <span className="dpp-repo">{x.repository.split("/").pop()}</span> : null}</span>
          {waiting ? <span className="dpp-target-n" title={`${waiting} waiting on main`} data-deploy-target-waiting={waiting}>{waiting}<span className="sr-only"> waiting</span></span> : null}
          {proof ? <span className="dpp-target-proof" data-proof={proof.state} data-target-proof={x.name}><code>{proof.sha?.slice(0, 7) ?? "no version"}</code>{PROOF_WORDS[proof.state]}</span> : null}
        </button>
      </li>
    );
  };
  const first = foldLead(internal, deploys);
  const now = first ? targetNow(first, deploys) : null;
  const tone = first ? targetTone(first, now!) : null;
  return (
    <>
      {main.map(chip)}
      {first ? (
        <li>
          <button type="button" className="dpp-target dpp-internal" aria-expanded={open} data-tone={tone!} onClick={() => setOpened(!open)} title={internal.map(targetName).join(", ")} data-deploy-internal={internal.length}>
            <ToneMark tone={tone!} asked={!!now!.open && !isGoing(now!.open)} />
            <span className="dpp-target-name">{t("internal")}</span>
            <ChevronRight className="dpp-internal-open" aria-hidden />
          </button>
        </li>
      ) : null}
      {open ? internal.map(chip) : null}
    </>
  );
}

/** What proves a service's version, beside it on its chip; the target's head says the rest. */
const PROOF_WORDS: Record<ProofState, string> = { confirmed: "one process confirmed", differs: "differs", unread: "not confirmed", recorded: "from its record", unknown: "" };

function targetWords(t: DeployTargetRow, n: ReturnType<typeof targetNow>, tone: TargetTone): string {
  if (tone === "going") return n.open && isGoing(n.open) ? "going out" : "asked for";
  if (tone === "failed") return "last deploy failed";
  if (tone === "unknown") return n.live ? "live" : "not tracked yet";
  if (tone === "current") return "up to date";
  return `${t.queue.commits} ${t.queue.commits === 1 ? "commit" : "commits"} waiting`;
}

export function ToneMark({ tone, asked = false }: { tone: TargetTone; asked?: boolean }) {
  // A deploy asked for with no commit yet sends nothing anyone can name: a still mark, never the spinner of one going out.
  if (tone === "going" && asked) return <i className="dpp-mark dpp-mark-dot" aria-hidden />;
  if (tone === "going") return <Loader2 className="dpp-mark animate-spin" aria-hidden />;
  if (tone === "failed") return <X className="dpp-mark" strokeWidth={3} aria-hidden />;
  if (tone === "current") return <Check className="dpp-mark" strokeWidth={3} aria-hidden />;
  if (tone === "unknown") return <CircleDashed className="dpp-mark" aria-hidden />;
  return <i className="dpp-mark dpp-mark-dot" aria-hidden />;
}
