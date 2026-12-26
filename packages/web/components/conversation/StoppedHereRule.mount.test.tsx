// The "you stopped here" line in the transcript: drawn above the first row
// after the person's last view, with how long ago, on which device and how
// many new, and not at all when the server has no point for them.
// Run: bun test components/conversation/StoppedHereRule.mount.test.tsx
import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoppedHere } from "../../lib/stoppedHere";

let visit: StoppedHere | null = null;
mock.module("../../hooks/useStoppedHere", () => ({ useStoppedHere: () => visit }));
mock.module("./RecapTile", () => ({ RecapTile: () => <i data-recap-stub /> }));
// The note's feed and ask live with the session (hooks/useRecapSession, tested on its own): here only that it is mounted with the visit.
const sessionCalls: Array<[string | undefined, StoppedHere | null | undefined, boolean]> = [];
mock.module("../../hooks/useRecapSession", () => ({ useRecapSession: (id: string | undefined, v: StoppedHere | null | undefined, active: boolean) => { sessionCalls.push([id, v, active]); } }));
const { useStoppedHereRule } = await import("../../hooks/useStoppedHereRule");
const { firstDrawnIndex, showLocalNewRule } = await import("../../lib/stoppedHere");

const NOW = Date.now();
const HOUR = 3_600_000;
const timeline = [NOW - 5 * HOUR, NOW - 4 * HOUR, NOW - 3 * HOUR, NOW - HOUR].map((timestamp, n) => ({ timestamp, id: `m${n}` }));

/** The transcript's wiring in ConversationView: the first row from the stop that draws takes the rule, and the
 *  device-local "New" rule (anchored at row `newAt`) is left out when that rule sits at or after it. */
function Feed({ hasMoreAbove = false, folded = [], newAt = -1, handoffs = new Map() }: { hasMoreAbove?: boolean; folded?: number[]; newAt?: number; handoffs?: Map<number, any[]> }) {
  const stopped = useStoppedHereRule("conv-1", timeline, hasMoreAbove, handoffs, "me");
  const draws = (i: number) => !folded.includes(i);
  const stoppedAt = firstDrawnIndex(stopped.at, timeline.length, draws);
  const unseenAt = firstDrawnIndex(newAt, timeline.length, draws);
  const showNewAt = showLocalNewRule(unseenAt, stoppedAt) ? unseenAt : -1;
  return (
    <>
      {timeline.map((m, i) => (
        <div key={m.id} data-row={m.id}>{i === showNewAt && <b data-new-rule />}{stopped.rulesAt(i, stoppedAt)}{draws(i) && <p>{m.id}</p>}</div>
      ))}
    </>
  );
}
const html = (props: Parameters<typeof Feed>[0] = {}) => renderToStaticMarkup(<Feed {...props} />);
const rowOf = (markup: string, id: string) => markup.split("<div data-row=").find((r) => r.startsWith(`"${id}"`)) ?? "";

describe("the stopped-here line", () => {
  test("mounts the recap's feed with the session, whether or not the tile row is drawn", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 2, more: false };
    sessionCalls.length = 0;
    html();
    expect(sessionCalls[0]?.[0]).toBe("conv-1");
    expect(sessionCalls[0]?.[1]).toBe(visit);
    // A first row that is above the loaded window draws no rule and no tile, and the feed is still mounted.
    sessionCalls.length = 0;
    html({ hasMoreAbove: true, folded: [0, 1, 2, 3] });
    expect(sessionCalls.length).toBeGreaterThan(0);
  });

  test("sits above the first message after the stop, and only there", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 2, more: false };
    const markup = html();
    expect(markup.match(/data-stopped-here/g)).toHaveLength(1);
    expect(rowOf(markup, "m2")).toContain("data-stopped-here");
    expect(rowOf(markup, "m2").indexOf("data-stopped-here")).toBeLessThan(rowOf(markup, "m2").indexOf("<p>m2</p>"));
    expect(rowOf(markup, "m1")).not.toContain("data-stopped-here");
  });

  test("says how long ago, on which device and how many are new", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 34, more: false };
    expect(html()).toContain("you stopped here, 3h ago on iPhone, 34 new");
  });

  test("a capped count reads 99+", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "desktop", new_count: 99, more: true };
    expect(html()).toContain("on desktop, 99+ new");
  });

  test("an unnamed surface leaves the device out", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "watch", new_count: 1, more: false };
    expect(html()).toContain("you stopped here, 3h ago, 1 new");
  });

  test("a point that is the person's own prompt names no device", () => {
    visit = { until: NOW - 1.5 * HOUR, surface: "prompt", new_count: 2, more: false };
    const markup = html();
    expect(markup).toContain("you stopped here, 1h ago, 2 new");
    expect(markup).not.toContain(" on ");
  });

  test("draws nothing without a point from the server", () => {
    visit = null;
    expect(html()).not.toContain("data-stopped-here");
  });

  test("draws nothing when the first new message is above the loaded window", () => {
    visit = { until: NOW - 9 * HOUR, surface: "web", new_count: 5, more: false };
    expect(html({ hasMoreAbove: true })).not.toContain("data-stopped-here");
    expect(html({ hasMoreAbove: false })).toContain("data-stopped-here");
  });

  test("a first new row that draws nothing (folded into a group above) hands the rule to the next row that does", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 2, more: false };
    const markup = html({ folded: [2] });
    expect(markup.match(/data-stopped-here/g)).toHaveLength(1);
    expect(rowOf(markup, "m2")).not.toContain("data-stopped-here");
    expect(rowOf(markup, "m3")).toContain("data-stopped-here");
    // Every row after the stop folded away: no rule over an empty tail.
    expect(html({ folded: [2, 3] })).not.toContain("data-stopped-here");
  });

  test("beside the device-local New rule: one of them when they say the same thing, both when the stop is earlier", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 2, more: false }; // the stop sits above m2
    expect(html({ newAt: 2 })).not.toContain("data-new-rule"); // same row: the stopped-here rule says it
    expect(html({ newAt: 2 })).toContain("data-stopped-here");
    expect(html({ newAt: 1 })).not.toContain("data-new-rule"); // the stop is after the local anchor
    const both = html({ newAt: 3 }); // the stop is above the local anchor: two moments
    expect(rowOf(both, "m2")).toContain("data-stopped-here");
    expect(rowOf(both, "m3")).toContain("data-new-rule");
    visit = null;
    expect(html({ newAt: 2 })).toContain("data-new-rule"); // nothing from the server: the local rule stays
  });

  test("shares its row with a handoff marker, the stopped-here rule first", () => {
    visit = { until: NOW - 3.5 * HOUR, surface: "ios", new_count: 2, more: false };
    const handoff = { from: "u1", to: "u2", from_name: "Ann", to_name: "Bob", at: NOW - 3 * HOUR, pending: false, seen: false };
    const row = rowOf(html({ handoffs: new Map([[2, [handoff]], [0, [handoff]]]) }), "m2");
    expect(row.indexOf("data-stopped-here")).toBeGreaterThan(-1);
    expect(row.indexOf("data-stopped-here")).toBeLessThan(row.indexOf("data-handoff-marker"));
    expect(html({ handoffs: new Map([[0, [handoff]]]) })).toContain("data-handoff-marker");
  });
});
