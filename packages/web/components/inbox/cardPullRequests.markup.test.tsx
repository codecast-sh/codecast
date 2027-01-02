// What the inbox card says of a session's pull requests: one chip, the one that
// most needs something, and a count of the rest (lib/prCardChoice), in both card
// styles. The list behind the count is a popover that mounts only while open, so
// the count itself is what the markup carries.

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { mockInboxStore } from "../__tests__/mockInboxStore";
import type { InboxSession } from "../../store/inboxStore";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { IdentityPrefsOverride } from "../../hooks/useIdentityPrefs";
import { identityPrefsOf } from "../../lib/sessionIdentity";
import { ThemeContext } from "../ThemeProvider";

process.env.TZ = "UTC";
const NOW = Date.UTC(2026, 8, 30, 18, 0);
Date.now = () => NOW;
const MIN = 60_000;
const UI = { show_model_badge: true, show_agent_icon: true, show_branch_pill: true, personify_sessions: false, show_characters: true, inbox_image_thumbs: false } as Record<string, unknown>;

const pr = (n: number, extra: Record<string, unknown> = {}) => ({ _id: `pr${n}`, repository: "acme/web", number: n, state: "open", draft: false, checks_state: "success", title: `Change ${n}`, ...extra });
const link = (n: number, conversation: string, tier = "committed") => [`l${n}${conversation}`, { _id: `l${n}${conversation}`, pull_request_id: `pr${n}`, conversation_id: conversation, tier }] as const;

const readState = mockInboxStore(() => ({
  machineRoster: [{ device_id: "laptop-here", is_remote: false, platform: "darwin", online: true, last_seen: 1, label: "This laptop" }],
  machineRosterLive: true,
  localDevice: { viewer: "me", deviceId: "laptop-here" },
  currentUser: { _id: "me" },
  teamMembers: [{ _id: "me", name: "Ashot Petrosian", email: "a@x.org" }],
  clientState: { ui: UI },
  drafts: {},
  pendingMessages: {},
  sessionCommands: {},
  sessionDecisions: {},
  blockedReviveRequestedAt: {},
  conversations: {},
  sessions: {},
  // c-linked links five pull requests the session never shepherded: one of them failing.
  pullRequests: Object.fromEntries([pr(1), pr(2), pr(3, { checks_state: "failure" }), pr(4), pr(5, { draft: true })].map((row) => [row._id, row])),
  pullRequestSessions: Object.fromEntries([1, 2, 3, 4, 5].map((n) => link(n, "c-linked", n % 2 ? "committed" : "observed"))),
}), { useTrackedStore: () => readState() });

const { SessionCard } = await import("./SessionCard");
const convex = offlineConvexClient("https://example.convex.cloud");
const STYLES = {
  modern: { theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} },
  classic: { theme: "light", toggleTheme: () => {}, visualStyle: "classic", setVisualStyle: () => {} },
} as const;

const base = {
  _id: "c1", session_id: "s1", agent_type: "claude_code", title: "Fix the auth race", message_count: 12,
  updated_at: NOW - 5.5 * MIN, agent_status_updated_at: NOW - 5.5 * MIN, started_at: NOW - 90 * MIN, last_heartbeat: NOW - 0.1 * MIN,
  is_idle: true, agent_status: "idle", has_pending: false, is_connected: true, project_path: "/Users/me/src/codecast", git_root: "/Users/me/src/codecast",
  user_id: "me", model: "claude-opus-4-1",
} as InboxSession;

function render(style: keyof typeof STYLES, overrides: Record<string, unknown>) {
  return renderToStaticMarkup(
    <ThemeContext.Provider value={STYLES[style] as never}>
      <MemoryRouter>
        <ConvexProvider client={convex}>
          <IdentityPrefsOverride.Provider value={identityPrefsOf(UI)}>
            <SessionCard session={{ ...base, ...overrides } as InboxSession} isActive={false} globalIndex={0} onSelect={() => {}} onClose={() => {}} onPin={() => {}} sessionLabel={null} isFavorite={false} />
          </IdentityPrefsOverride.Provider>
        </ConvexProvider>
      </MemoryRouter>
    </ThemeContext.Provider>,
  );
}

const line = (n: number, state: string) => ({ pr_id: `pr${n}`, repository: "acme/web", number: n, title: `Change ${n}`, state });
const status = (primary: string, ...others: [number, string][]) => ({ ...line(1, primary), at: 1, ...(others.length ? { others: others.map(([n, s]) => line(n, s)) } : {}) });
// The pull request chips a card draws, each a link: the Modern branch slot's, or a pull request chip's.
const chips = (html: string) => (html.match(/<a [^>]*(?:data-mc-chip="pr"|data-pr-state=)[^>]*>/g) ?? []).length;
const counted = (html: string) => Number(html.match(/data-card-prs-more="(\d+)"/)?.[1] ?? 0);
const leadNumber = (html: string) => Number(html.match(/href="\/pr\/acme\/web\/(\d+)"/)?.[1] ?? 0);

describe.each(["modern", "classic"] as const)("the %s card's pull requests", (style) => {
  test("one pull request is one chip and no count", () => {
    const html = render(style, { _id: "c-one", pr_status: status("approved") });
    expect(chips(html)).toBe(1);
    expect(counted(html)).toBe(0);
    expect(html).not.toContain("data-card-prs-more");
  });

  test("two are one chip, the one that needs something, and +1", () => {
    const html = render(style, { _id: "c-two", pr_status: status("approved", [2, "ci_red"]) });
    expect(chips(html)).toBe(1);
    expect(counted(html)).toBe(1);
    expect(leadNumber(html)).toBe(2);
    expect(html).toContain("2 pull requests");
  });

  test("five are still one chip, and +4", () => {
    const html = render(style, { _id: "c-five", pr_status: status("ready", [2, "review_pending"], [3, "draft"], [4, "changes_requested"], [5, "approved"]) });
    expect(chips(html)).toBe(1);
    expect(counted(html)).toBe(4);
    expect(leadNumber(html)).toBe(4);
    expect(html).toContain("5 pull requests");
  });

  test("with the primary first among equals the server's primary is the chip", () => {
    const html = render(style, { _id: "c-tie", pr_status: status("ci_red", [2, "ci_red"], [3, "ci_red"]) });
    expect(leadNumber(html)).toBe(1);
    expect(counted(html)).toBe(2);
  });

  test("linked pull requests with no shepherd are one chip too, the failing one first", () => {
    const html = render(style, { _id: "c-linked" });
    expect(chips(html)).toBe(1);
    expect(counted(html)).toBe(4);
    expect(leadNumber(html)).toBe(3);
  });

  test("a session with none draws none", () => {
    const html = render(style, { _id: "c-none" });
    expect(chips(html)).toBe(0);
    expect(html).not.toContain("data-card-prs");
  });
});
