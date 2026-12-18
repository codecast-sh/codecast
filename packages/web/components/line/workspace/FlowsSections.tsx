"use client";
// The Flows sections on the Flows page itself (lib/line/flowsNav.ts). Where the app's sidebar is hidden (a phone, a
// collapsed sidebar) they are a tab row at the top of the content, each with its one count; where it shows, the
// sidebar nests them under its Flows row and this draws nothing. And the strip under a Flows page's title: each
// stage's figure and what is wrong with it, each a link to the list it counts.
import Link from "next/link";
import { useInboxStore, selectNavHidden } from "../../../store/inboxStore";
import { useIsPhone } from "../../../hooks/useIsPhone";
import type { FlowsSection, StripFigure } from "../../../lib/line/flowsNav";
import "./flowsSections.css";

export function FlowsTabRow({ sections }: { sections: FlowsSection[] }) {
  const navHidden = useInboxStore(selectNavHidden);
  const phone = useIsPhone();
  if (!navHidden && !phone) return null;
  return (
    <nav className="fs-tabs" aria-label="Flows sections" data-flows-tabs>
      {sections.map((s) => (
        <Link key={s.key} href={s.href} className="fs-tab" aria-current={s.active ? "page" : undefined} data-flows-section={s.key}>
          {s.label}
          {s.n != null ? <span className="fs-n" data-bad={s.bad ? "" : undefined}>{s.n.toLocaleString()}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

export function FlowsStrip({ figures }: { figures: StripFigure[] }) {
  return (
    <div className="fs-strip" data-flows-strip>
      {figures.filter((f) => f.n != null).map((f) => (
        <span key={f.key} className="fs-fig" data-flows-fig={f.key}>
          <Link href={f.href} className="fs-fig-a" data-flows-fig-n={f.key}><b>{f.n!.toLocaleString()}</b> {f.unit}</Link>
          {f.states.map((s, i) => <span key={i}>{" · "}<Link href={s.href} className="fs-fig-a" data-bad={s.bad ? "" : undefined} data-flows-fig-state={s.words}>{s.words}</Link></span>)}
        </span>
      ))}
    </div>
  );
}
