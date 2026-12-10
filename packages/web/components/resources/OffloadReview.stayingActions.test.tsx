// ct-108261: a busy session that stays on an overloaded machine is listed in
// the offload review, and the person reading it must be able to open it or
// stop it right there, not go find it in the sidebar.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { OffloadReview } from "./OffloadReview";
import type { OffloadPlan, ResourceActions, ResourceSession } from "./types";

const now = 1_765_000_000_000;
const sample = { at: now, cpuPercent: 97, memoryTotal: 16e9, memoryAvailable: 1e9, memoryAvailableIsEstimate: false, logicalCpus: 8, load1: 9, pressure: "critical", processCount: 40 } as OffloadPlan["sourceSample"];

const TITLE = "The following is the Codex agent history";
const plan: OffloadPlan = {
  deviceId: "laptop",
  sourceSample: sample,
  incident: null,
  generatedAt: now,
  destinations: [{ deviceId: "cloud", name: "cloud-1", role: "cloud_linux", online: true, sample: { ...sample, cpuPercent: 10, memoryAvailable: 12e9, pressure: "normal" } as OffloadPlan["sourceSample"] }],
  candidates: [],
  notOffered: [],
  staying: [{ sessionId: "codex-1", reason: "Not Claude Code", cpu: 180, rss: 4e9, background: false, lowered: 0, processCount: 3 }],
};
const sessions: ResourceSession[] = [{ sessionId: "codex-1", conversationId: "conv-1", shortId: "jx1codex", title: TITLE, agentType: "codex", deviceId: "laptop", state: "working", lastActiveAt: now }];

// Every action a fix might wire is present, so a control that hides when its
// action is missing still shows.
const actions = new Proxy({} as ResourceActions, { get: (_t, k) => (typeof k === "string" && k.startsWith("on") ? () => undefined : undefined) });

function stayingRow(): string {
  const html = renderToStaticMarkup(
    <MemoryRouter><OffloadReview plan={plan} sessions={sessions} sourceName="laptop" now={now} actions={actions} onClose={() => {}} /></MemoryRouter>,
  );
  const start = html.indexOf('data-staying="codex-1"');
  expect(start).toBeGreaterThan(-1);
  const open = html.lastIndexOf("<div", start);
  // The row is one div; walk to its matching close.
  let depth = 0, i = open;
  const re = /<\/?div\b[^>]*>/g;
  re.lastIndex = open;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    depth += m[0].startsWith("</") ? -1 : 1;
    if (depth === 0) { i = m.index + m[0].length; break; }
  }
  const row = html.slice(open, i);
  // The row we cut is the real one: it names the session and carries Background.
  expect(row).toContain(TITLE);
  expect(row).toContain("Background");
  return row;
}

test("a staying session's row opens the session", () => {
  const row = stayingRow();
  const opensByTitle = new RegExp(`<(a|button)\\b[^>]*>(?:(?!</\\1>).)*${TITLE}`, "s").test(row);
  const openControl = /<(a|button)\b[^>]*>(?:(?!<\/\1>).)*\bOpen\b/s.test(row) || /<(a|button)\b[^>]*aria-label="Open[^"]*"/.test(row);
  expect(opensByTitle || openControl).toBe(true);
});

test("a staying session's row can stop the session", () => {
  const row = stayingRow();
  const stop = /<button\b[^>]*>(?:(?!<\/button>).)*\b(Stop|Kill|End)\b/s.test(row) || /<button\b[^>]*aria-label="(Stop|Kill|End)[^"]*"/.test(row);
  expect(stop).toBe(true);
});
