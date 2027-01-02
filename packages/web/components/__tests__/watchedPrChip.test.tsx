// The chip of a pull request this person's own machine watches: it opens GitHub, never a codecast page, and says why
// polling stopped. Run: cd packages/web && bun test --isolate components/__tests__/watchedPrChip.test.tsx
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { PrStatusChip } from "../PrStatusChip";
import { ModernBranchChip } from "../inbox/ModernCardParts";

const base = { pr_id: "w1", repository: "acme/widgets", number: 7, title: "Add the thing", state: "open", at: 0 };
const now = Date.now();
const html = (status: Parameters<typeof PrStatusChip>[0]["status"]) => renderToStaticMarkup(<MemoryRouter><PrStatusChip status={status} /></MemoryRouter>);

test("a pull request the App serves still opens its codecast page", () => {
  const out = html(base);
  expect(out).toContain('href="/pr/acme/widgets/7"');
  expect(out).not.toContain("data-watch-stopped");
});

test("a watched one opens GitHub in a new tab, and has no codecast page", () => {
  const out = html({ ...base, watch: { looked_at: now - 60_000 } });
  expect(out).toContain('href="https://github.com/acme/widgets/pull/7"');
  expect(out).toContain('target="_blank"');
  expect(out).toContain('rel="noopener noreferrer"');
  expect(out).not.toContain("/pr/acme");
  expect(out).not.toContain("data-watch-stopped");
});

test("each reason polling stopped is said in the chip", () => {
  const says = (problem: "signed_out" | "no_access" | "not_found" | "rate_limited") => html({ ...base, watch: { looked_at: now, problem } });
  expect(says("signed_out")).toContain("gh is signed out");
  expect(says("no_access")).toContain("gh has no access to this repository");
  expect(says("not_found")).toContain("gh cannot find this pull request");
  expect(says("rate_limited")).toContain("GitHub is rate limiting this machine");
  expect(says("signed_out")).toContain('data-watch-stopped="problem"');
});

test("a machine that has not looked for thirty minutes is said to be off, and one that looked a moment ago is not", () => {
  expect(html({ ...base, watch: { looked_at: now - 31 * 60_000 } })).toContain("Not checked lately");
  expect(html({ ...base, watch: { looked_at: now - 29 * 60_000 } })).not.toContain("Not checked lately");
});

test("the card's one chip, when the watched pull request is the one chosen, says why polling stopped and opens GitHub", () => {
  const lead = { id: "w1", repository: "acme/widgets", number: 7, title: "Add the thing", state: "open" as const, ci: null, tier: "committed" as const, face: "open", watch: { looked_at: now, problem: "signed_out" as const } };
  const out = renderToStaticMarkup(<MemoryRouter><ModernBranchChip session={{} as any} showBranch={false} lead={lead} /></MemoryRouter>);
  expect(out).toContain('data-watch-stopped="problem"');
  expect(out).toContain('href="https://github.com/acme/widgets/pull/7"');
});
