// The chip of a pull request this person's own machine watches: it opens GitHub, never a codecast page, and says why
// polling stopped. Run: cd packages/web && bun test --isolate components/__tests__/watchedPrChip.test.tsx
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { PrListRow, PrStack, PrStatusChip } from "../PrStatusChip";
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

const GITHUB_ANCHOR = /<a [^>]*href="https:\/\/github\.com[^>]*>.*?<\/a>/s;
const watchOf = (problem?: "signed_out" | "no_access" | "not_found" | "rate_limited", extra: Record<string, unknown> = {}) => ({ looked_at: now, ...(problem ? { problem } : {}), device_id: "dev-1", ...extra });

test("what only the person can mend wears a mark of its own beside the number, and it leads to that machine's row in Settings", () => {
  for (const problem of ["signed_out", "no_access"] as const) {
    const out = html({ ...base, watch: watchOf(problem) });
    expect(out).toContain(`data-watch-mark="${problem}"`);
    expect(out).toContain('href="/settings/devices?machine=dev-1"');
    // The number still opens GitHub, and the mark is not inside that link.
    expect(out.match(GITHUB_ANCHOR)![0]).toContain("https://github.com/acme/widgets/pull/7");
    expect(out.match(GITHUB_ANCHOR)![0]).not.toContain("data-watch-mark");
  }
});

test("the mark is named for a screen reader, with the reason and where it leads", () => {
  expect(html({ ...base, watch: watchOf("signed_out") })).toContain('aria-label="Polling stopped: gh is signed out or not installed. Open this machine&#x27;s settings"');
});

test("an older cli names no machine: the mark leads to the page itself", () => {
  const out = html({ ...base, watch: { looked_at: now, problem: "signed_out" } });
  expect(out).toContain('href="/settings/devices"');
});

test("a rate limit and a machine that is off draw nothing on the card, and say so on hover", () => {
  const limited = html({ ...base, watch: watchOf("rate_limited") });
  expect(limited).not.toContain("data-watch-mark");
  expect(limited).not.toContain("data-watch-stopped");
  expect(limited).toMatch(/title="[^"]*GitHub is rate limiting this machine/);
  const off = html({ ...base, watch: { looked_at: now - 31 * 60_000 } });
  expect(off).not.toContain("data-watch-mark");
  expect(off).toMatch(/title="[^"]*Not checked lately/);
  expect(html({ ...base, watch: { looked_at: now - 29 * 60_000 } })).not.toContain("Not checked lately");
});

test("a problem nobody repeated for half an hour is a machine that is off, on the card and in the panel alike", () => {
  const stale = { looked_at: now - 5_000, problem: "signed_out" as const, problem_at: now - 31 * 60_000 };
  const card = html({ ...base, watch: stale });
  expect(card).not.toContain("data-watch-mark");
  expect(card).toMatch(/title="[^"]*Not checked lately/);
  const panel = renderToStaticMarkup(<MemoryRouter><PrStack prs={{ lead: { ...lead(), watch: stale }, all: [{ ...lead(), watch: stale }], more: 0 }} /></MemoryRouter>);
  expect(panel).toContain(">machine off<");
  expect(panel).not.toContain("data-watch-mark");
});

test("a pull request gh cannot find is said nowhere on the card", () => {
  const out = html({ ...base, watch: watchOf("not_found") });
  expect(out).not.toContain("data-watch-mark");
  expect(out).not.toContain("cannot find");
});

test("a watched pull request that is well looks as it did: one link, no mark, nothing said", () => {
  const out = html({ ...base, watch: watchOf() });
  expect(out).not.toContain("data-watch");
  expect(out).not.toContain("Polling stopped");
  expect(out.match(/<a /g)).toHaveLength(1);
});

const lead = (problem?: any, extra: Record<string, unknown> = {}) => ({ id: "w1", repository: "acme/widgets", number: 7, title: "Add the thing", state: "open" as const, ci: null, tier: "committed" as const, face: "open", watch: watchOf(problem, extra) });
const stack = (problem: any, more = 0) => {
  const all = [lead(problem), ...Array.from({ length: more }, (_, i) => ({ ...lead(undefined), id: `w${i + 2}`, number: 8 + i, watch: undefined }))];
  return renderToStaticMarkup(<MemoryRouter><PrStack prs={{ lead: all[0], all, more }} /></MemoryRouter>);
};

test("the panel says every stop in a word or two, dim, and only what the person must mend has the mark", () => {
  expect(stack("signed_out")).toContain(">gh signed out<");
  expect(stack("signed_out")).toContain("data-watch-mark");
  expect(stack("no_access")).toContain(">gh no access<");
  expect(stack("rate_limited")).toContain(">rate limited<");
  expect(stack("rate_limited")).not.toContain("data-watch-mark");
  expect(stack("not_found")).toContain(">not found<");
  expect(stack("not_found")).not.toContain("data-watch-mark");
  expect(renderToStaticMarkup(<MemoryRouter><PrStack prs={{ lead: { ...lead(), watch: { looked_at: now - 31 * 60_000 } }, all: [{ ...lead(), watch: { looked_at: now - 31 * 60_000 } }], more: 0 }} /></MemoryRouter>)).toContain(">machine off<");
  expect(stack(undefined)).not.toContain("data-watch");
});

test("the words and the mark use the app's own tooltip, not the browser's title", () => {
  // The chip beside them still names the stop in its own hover; the mark and the words carry no title of their own.
  expect(stack("rate_limited")).toMatch(/title="[^"]*Polling stopped: GitHub is rate limiting this machine/);
  expect(stack("rate_limited")).not.toMatch(/<span data-watch-words[^>]*title=/);
  expect(stack("signed_out")).not.toMatch(/<a[^>]*data-watch-mark[^>]*title=/);
  expect(stack("signed_out")).toMatch(/data-watch-mark="signed_out"[^>]*aria-label="Polling stopped: gh is signed out or not installed\. Open this machine&#x27;s settings"/);
});

test("in a stack the mark stands beside the button, which cannot hold a link", () => {
  const out = stack("signed_out", 2);
  const button = out.match(/<button[^>]*data-pr-stack.*?<\/button>/s)![0];
  expect(button).not.toContain("data-watch-mark");
  expect(out).toContain("data-watch-mark");
  expect(out.indexOf("data-watch-mark")).toBeGreaterThan(out.indexOf("</button>"));
});

test("a row of the list has the mark at its end, and the panel's list adds the words", () => {
  const row = (problem: any, words?: boolean) => renderToStaticMarkup(<MemoryRouter><PrListRow repository="acme/widgets" number={7} title="Add the thing" watch={watchOf(problem)} words={words} onOpen={() => {}} chip={<span>chip</span>} /></MemoryRouter>);
  const out = row("signed_out", true);
  expect(out).toContain("data-watch-mark");
  expect(out).toContain(">gh signed out<");
  expect(out.match(GITHUB_ANCHOR)![0]).not.toContain("data-watch-mark");
  expect(row("signed_out")).not.toContain(">gh signed out<");
  expect(row("rate_limited", true)).not.toContain("data-watch-mark");
  expect(row("rate_limited", true)).toContain(">rate limited<");
  expect(row(undefined, true)).not.toContain("data-watch");
  // A pull request gh cannot find is said in the panel's words only, to no one else.
  expect(row("not_found", true)).toContain(">not found<");
  expect(row("not_found", true)).not.toContain("sr-only");
});

test("the card's one chip, when the watched pull request is the one chosen, carries the mark and opens GitHub from the number", () => {
  const lead = { id: "w1", repository: "acme/widgets", number: 7, title: "Add the thing", state: "open" as const, ci: null, tier: "committed" as const, face: "open", watch: { looked_at: now, problem: "signed_out" as const, device_id: "dev-1" } };
  const card = (l: typeof lead) => renderToStaticMarkup(<MemoryRouter><ModernBranchChip session={{} as any} showBranch={false} lead={l} /></MemoryRouter>);
  const out = card(lead);
  expect(out).toContain('data-watch-mark="signed_out"');
  expect(out).toContain('href="/settings/devices?machine=dev-1"');
  expect(out.match(GITHUB_ANCHOR)![0]).toContain("https://github.com/acme/widgets/pull/7");
  expect(out.match(GITHUB_ANCHOR)![0]).not.toContain("data-watch-mark");
  // A rate limit: no mark, the sentence on hover. A missing pull request: nothing. Well: nothing either.
  const limited = card({ ...lead, watch: { looked_at: now, problem: "rate_limited" as any } });
  expect(limited).not.toContain("data-watch-mark");
  expect(limited).toMatch(/title="[^"]*GitHub is rate limiting this machine/);
  expect(card({ ...lead, watch: { looked_at: now, problem: "not_found" as any } })).not.toContain("cannot find");
  expect(card({ ...lead, watch: { looked_at: now } })).not.toContain("data-watch");
});
