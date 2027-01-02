"use client";
// The track of a Shipping card whose change has a record (docs/architecture/changes.md CH4): the stages every surface
// draws, with the lifecycle's word, or the column's own where it knows better (lib/deploys/cardNow).
import type { ReactNode } from "react";
import type { Lifecycle } from "@codecast/shared/changeLifecycle";
import type { RunState } from "../../lib/deploys/board";
import { ChangeTrack } from "../changes/ChangeChip";
import { RecordTrack } from "./DeployChange";
import "./deployChange.css";

export function CardTrack({ lifecycle, speaks, state, word, href, detail }: {
  lifecycle: Lifecycle;
  /** The lifecycle's word is true of this card. */
  speaks: boolean;
  /** The column's own state, drawn where it is not. */
  state: RunState;
  /** The column's word as something to act on; plain words otherwise. */
  word?: ReactNode;
  /** What the lifecycle's word waits on. */
  href?: string | null;
  detail?: ReactNode;
}) {
  if (speaks) return <RecordTrack lifecycle={lifecycle} href={href} detail={detail} />;
  return (
    <div className="dpc-track" data-deploy-change-track={lifecycle.now.stage} data-deploy-overruled="">
      <span className="chg not-prose dpc-chip" data-bare="" data-tone={state.tone}>
        <ChangeTrack lifecycle={lifecycle} />
        <span className="chg-word" data-deploy-run-state>{word ?? state.word}</span>
      </span>
      {detail}
    </div>
  );
}
