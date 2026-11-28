import { expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { SidebarNavView, type SidebarNavActive } from "./SidebarNav";
import { ModernNavView } from "./ModernNav";
import type { SectionRowSpec } from "./navPrimitives";
import type { NavGates } from "../../lib/navRegistry";

// Inside Flows its sections nest under the sidebar's Flows row in both styles (lib/line/flowsNav.ts), each a real
// link with its one count; outside, the Flows row stands alone.
const shut = { items: [], expanded: false, onToggle: () => {} };
const rows: SectionRowSpec[] = [
  { id: "flows:pipelines", name: "Pipelines", href: "/flows", path: "/flows", active: true, onSelect: () => {} },
  { id: "flows:flows", name: "Runs", href: "/flows?view=line&mode=map", path: "/flows?view=line&mode=map", trailing: <span data-flows-count="bad">2,333</span>, onSelect: () => {} },
];
const ACTIVE: SidebarNavActive = { tasks: false, docs: false, code: false, files: false, pages: false, sessions: false, line: true, triggers: false, org: false, windows: false };
const GATES: NavGates = { chat: true, calls: true, changes: true, org: true, line: true, priorities: true, team: true, staff: true };

const classic = (flowsSections?: SectionRowSpec[]) => renderToStaticMarkup(
  <MemoryRouter><SidebarNavView isNarrow={false} active={ACTIVE} tasks={shut} docs={shut} orgOn flowsSections={flowsSections} /></MemoryRouter>,
);
const modern = (flowsSections?: SectionRowSpec[]) => renderToStaticMarkup(
  <MemoryRouter><ModernNavView isNarrow={false} live={{}} activeId="flows" gates={GATES} tasks={shut} docs={shut} flowsSections={flowsSections} /></MemoryRouter>,
);

for (const [style, draw] of [["Classic", classic], ["Modern", modern]] as const) {
  test(`${style}: inside Flows the sections are links under the Flows row, the open one marked, the bad count kept`, () => {
    const html = draw(rows);
    expect(html).toContain('href="/flows?view=line&amp;mode=map"');
    expect(html).toMatch(/<a[^>]*href="\/flows"[^>]*aria-current="page"[^>]*data-nav-subrow|<a[^>]*data-nav-subrow[^>]*aria-current="page"/);
    expect(html).toContain(">Runs<");
    expect(html).toContain('data-flows-count="bad"');
  });

  test(`${style}: outside Flows the row is Flows alone`, () => {
    const html = draw(undefined);
    expect(html).toContain(">Flows<");
    expect(html).not.toContain("data-nav-subrow");
  });
}
