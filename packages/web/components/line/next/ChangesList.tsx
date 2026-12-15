"use client";
// Changes: every item on its way to Live, the stage it is at, and what it
// waits on. Filter by kind and by who asked. A row opens the item's journey.
import { useMemo, useState } from "react";
import type { ItemRef, PathModel } from "../../../lib/line/pathModel";
import { STAGES } from "../../../lib/line/pathModel";
import { ago, allItems, KIND_WORDS, STAGE_WORDS, waitWords } from "./pathView";

const KINDS: Array<{ id: ItemRef["kind"] | "all"; label: string }> = [
  { id: "all", label: "All" },
  { id: "request", label: "Requests" },
  { id: "fix", label: "Fixes" },
  { id: "change", label: "Engineers'" },
];

export function ChangesList({ model, onItem }: { model: PathModel; onItem: (id: string) => void }) {
  const [kind, setKind] = useState<ItemRef["kind"] | "all">("all");
  const [by, setBy] = useState<string>("");
  const items = useMemo(() => allItems(model), [model]);
  const people = useMemo(() => [...new Set(items.map((i) => i.item.by).filter(Boolean))].sort() as string[], [items]);
  const rows = items.filter((i) => (kind === "all" || i.item.kind === kind) && (!by || i.item.by === by)).sort((a, b) => a.since - b.since);
  return (
    <div className="fx-changes">
      <div className="fx-filters">
        <div className="rpl-seg" role="radiogroup" aria-label="Kind">
          {KINDS.map((k) => <button key={k.id} type="button" role="radio" aria-checked={kind === k.id} onClick={() => setKind(k.id)}>{k.label}</button>)}
        </div>
        <select className="fx-select" value={by} onChange={(e) => setBy(e.target.value)} aria-label="Asked by">
          <option value="">Anyone</option>
          {people.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <span className="fx-count">{rows.length}</span>
      </div>
      <table className="fx-table">
        <thead><tr><th>Stage</th><th>What</th><th>Where</th><th>Waiting on</th><th className="fx-num">For</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.item.id} onClick={() => onItem(r.item.id)}>
              <td><StageDots at={r.stage} /></td>
              <td>
                <span className="fx-what"><span className="fx-kind" data-kind={r.item.kind}>{KIND_WORDS[r.item.kind]}</span><span className="fx-id">{r.item.id}</span></span>
                <span className="fx-what-title">{r.item.title}</span>
              </td>
              <td>{r.where}</td>
              <td data-who={r.waitingOn?.kind === "person" ? "person" : undefined}>{r.waitingOn ? waitWords(r.waitingOn) : ""}</td>
              <td className="fx-num">{ago(r.since, model.asOf)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Asked · Tested · Building · Shipping · Live as five dots, done up to `at`. */
export function StageDots({ at, failed = false }: { at: (typeof STAGES)[number]; failed?: boolean }) {
  const here = STAGES.indexOf(at);
  return (
    <span className="fx-dots" title={STAGE_WORDS[at]}>
      {STAGES.map((s, i) => <i key={s} data-state={i < here ? "done" : i === here ? (failed ? "failed" : "now") : "todo"} />)}
      <span className="fx-dots-word">{STAGE_WORDS[at]}</span>
    </span>
  );
}
