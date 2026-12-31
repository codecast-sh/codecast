"use client";
// Dropping a change before it lands (docs/architecture/changes.md CH12): the shared review says what goes with it and
// that it is final, offers to close its pull request too, and takes a line of why. The record closes at once; the pull
// request is closed on GitHub as this person, and a refusal there is said.
import { useState } from "react";
import { Ban } from "lucide-react";
import { useAction } from "convex/react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import { tActive } from "@codecast/shared/i18n";
import { useDecisionRow } from "../../../hooks/useDecisionRow";
import { useT } from "../../../hooks/useI18n";
import { canDrop, dropFacts, settledCard } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { serverErrorText } from "../../../lib/errorCause";
import { useInboxStore } from "../../../store/inboxStore";
import { canKeepPull, dropLedger } from "../../consequential/changeLedgers";
import { SwitchReview } from "../../consequential/ConsequentialSwitch";
import { Button } from "../../ui/button";

/** The review's own line and its key column (SwitchReview). */
const ROW = "flex items-center gap-3 border-b border-sol-border/60 px-5 py-2.5 text-[12.5px]";
const KEY = "w-[6rem] shrink-0 truncate text-sol-text-dim";

export function DropChange({ change }: { change: CodeChangeView }) {
  const t = useT();
  const [reviewing, setReviewing] = useState(false);
  const [keep, setKeep] = useState(false);
  const [note, setNote] = useState("");
  // Whether a yes stands for it is what its answered card says; read once someone means to drop it.
  const answered = useDecisionRow(reviewing ? settledCard(change) : null);
  const closePull = useAction(api.prCli.close);
  if (!canDrop(change)) return null;
  const facts = dropFacts(change, answered);
  const keeping = keep && canKeepPull(facts);

  const confirm = async () => {
    setReviewing(false);
    const store = useInboxStore.getState();
    try {
      const dropped = await (note.trim() ? store.dropCodeChange(change.short_id, note.trim()) : store.dropCodeChange(change.short_id));
      const pull = dropped?.pull_request;
      if (keeping || !pull || !facts.pull) return;
      const said = (await closePull(pull)) as { error?: string } | null | undefined;
      if (said?.error) toast.error(tActive("{id} is dropped, and #{number} is still open: {why}", { id: change.short_id, number: pull.number, why: said.error }));
    } catch (e) {
      toast.error(serverErrorText(e));
    }
  };

  return (
    <>
      <Button type="button" variant="ghost" size="sm" onClick={() => { setKeep(false); setNote(""); setReviewing(true); }} aria-haspopup="dialog" className="cho-drop" data-change-drop>
        <Ban aria-hidden />{t("Drop")}
      </Button>
      {reviewing ? (
        <SwitchReview
          ledger={dropLedger(change, facts, keeping, t)}
          onClose={() => setReviewing(false)}
          onConfirm={() => void confirm()}
        >
          {canKeepPull(facts) ? (
            <label className={`${ROW} cursor-pointer`}>
              <span className={KEY}>{t("Pull request")}</span>
              <input type="checkbox" checked={!keep} onChange={(e) => setKeep(!e.target.checked)} className="h-4 w-4" style={{ accentColor: "var(--sol-orange)" }} data-change-drop-pull />
              <span className="min-w-0 truncate text-sol-text">{t("Close #{number}", { number: facts.pull!.number })}</span>
            </label>
          ) : null}
          <label className={ROW}>
            <span className={KEY}>{t("Why")}</span>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={2000}
              placeholder={t("Optional")}
              className="h-7 min-w-0 flex-1 rounded-md border border-sol-border bg-transparent px-2 text-sol-text placeholder:text-sol-text-dim focus-visible:outline-none cho-drop-note"
              data-change-drop-note
            />
          </label>
        </SwitchReview>
      ) : null}
    </>
  );
}
