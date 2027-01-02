"use client";
// What a Ship press shows of the change it is for (docs/architecture/changes.md CH10, rule 13): the pick, where the
// session has several open, and why the server refused one, with the change it named a press away.
import { useId } from "react";
import Link from "next/link";
import { entityRoute } from "@codecast/shared/entities";
import { useT } from "../../../hooks/useI18n";
import type { ShipChoice } from "../../../hooks/useShipChoice";
import type { ShipRefusal } from "../../../hooks/useShipPress";
import "../../ship/ship.css";

/** The session's open changes as one radio group, none picked for the person. Nothing where there is no choice to make. */
export function ShipChangePick({ choice }: { choice: ShipChoice }) {
  const t = useT();
  const name = useId();
  if (choice.options.length < 2) return null;
  return (
    <div className="shp shp-flows" role="radiogroup" aria-label={t("Change")} data-ship-changes={choice.options.length}>
      {choice.options.map((c) => (
        <label key={c._id} className="shp-flow shp-change" data-ship-change={c.short_id}>
          <input type="radio" className="shp-radio" name={name} value={c.short_id} checked={c.short_id === choice.change?.short_id} onChange={() => choice.pick(c.short_id)} />
          <b title={c.title}>{c.title}</b>
          <span className="shp-path">{[c.short_id, c.branch, c.pr_number ? `#${c.pr_number}` : null].filter(Boolean).join(" · ")}</span>
        </label>
      ))}
    </div>
  );
}

/** A press the server refused, in its own words. */
export function ShipRefused({ refusal, className = "sj-note" }: { refusal: ShipRefusal | null; className?: string }) {
  const t = useT();
  if (!refusal) return null;
  return (
    <p className={className} role="alert" data-ship-refused>
      {refusal.why}
      {refusal.change ? <>{" "}<Link className="shp-link" href={entityRoute("change", refusal.change)!}>{t("Open {id}", { id: refusal.change })}</Link></> : null}
    </p>
  );
}
