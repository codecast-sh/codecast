"use client";
// Library: every flow and segment the team has, none hidden. Whether it runs,
// where runs read it from (and whether that copy is stale), what it is made of
// and what uses it. A row opens the flow's own page.
import { Fragment, useState } from "react";
import Link from "next/link";
import { MessageSquarePlus } from "lucide-react";
import type { LibraryEntry, PathModel } from "../../../lib/line/pathModel";
import { ago } from "./pathView";

const STATUS_WORDS: Record<LibraryEntry["status"], string> = { live: "Live", used: "In use", idle: "Idle", retiring: "Retiring" };
const ORDER: LibraryEntry["status"][] = ["live", "used", "idle", "retiring"];

export function LibraryView({ model }: { model: PathModel }) {
  const now = model.asOf;
  const [open, setOpen] = useState<string | null>(null);
  // Composition read both ways, so a flow lists every segment that names it as a user.
  const madeOf = (f: LibraryEntry) => [...new Set([...f.uses, ...model.library.filter((x) => x.usedBy.includes(f.slug)).map((x) => x.slug)])];
  const usedBy = (f: LibraryEntry) => [...new Set([...f.usedBy, ...model.library.filter((x) => x.uses.includes(f.slug)).map((x) => x.slug)])];
  const rows = [...model.library].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || (a.kind === b.kind ? b.runs30d - a.runs30d : a.kind === "flow" ? -1 : 1));
  return (
    <table className="fx-table fx-lib">
      <thead><tr><th>Flow</th><th>Status</th><th>Made of</th><th>Used by</th><th>Runs from</th><th className="fx-num">30 days</th><th className="fx-num">Last ran</th></tr></thead>
      <tbody>
        {rows.map((f) => (
          <Fragment key={f.slug}>
          <tr data-status={f.status}>
            <td>
              <Link href={`/flows/${f.slug}`} className="fx-lib-name">{f.name}</Link>
              <span className="fx-lib-slug">{f.kind === "segment" ? "segment · " : ""}{f.slug} · {f.steps} steps</span>
            </td>
            <td><span className="fx-status" data-status={f.status}>{STATUS_WORDS[f.status]}</span></td>
            <td className="fx-lib-list">{madeOf(f).join(", ")}</td>
            <td className="fx-lib-list">{usedBy(f).join(", ")}</td>
            <td>{f.runsFrom === "checkout" ? "repo file" : "library copy"}{f.stale ? <button type="button" className="fx-stale" aria-expanded={open === f.slug} onClick={() => setOpen(open === f.slug ? null : f.slug)}>out of step</button> : null}</td>
            <td className="fx-num">{f.runs30d.toLocaleString()}</td>
            <td className="fx-num" data-tone={f.lastRanAt && now - f.lastRanAt > 7 * 86_400_000 ? "warn" : undefined}>{f.lastRanAt ? ago(f.lastRanAt, now) : "never"}</td>
          </tr>
          {open === f.slug && f.stale ? (
            <tr className="fx-lib-note"><td colSpan={7}>
              <span>{f.stale}</span>
              <button type="button" className="fx-ask"><MessageSquarePlus aria-hidden />Ask an agent to fix</button>
            </td></tr>
          ) : null}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}
