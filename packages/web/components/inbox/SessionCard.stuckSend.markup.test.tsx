// ct-104848: the inbox row and the open conversation must agree about a send
// the agent never took. The bubble (components/conversation/blocks/turnBlocks,
// lib/pendingBanner pendingBannerState) judges an unconfirmed send to an idle
// agent past the idle grace "stuck" and offers Resend. The row for the same
// session must not then call it Working / Sending, which tells the person to
// keep waiting while the conversation tells them to act.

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
import { SESSION_STATUS, type SessionStatus } from "../../lib/sessionStatus";
import { pendingBannerState } from "../../lib/pendingBanner";
import { PENDING_IDLE_GRACE_MS } from "../conversation/pendingSend";

process.env.TZ = "UTC";
const NOW = Date.UTC(2026, 8, 30, 18, 0);
Date.now = () => NOW;
const MIN = 60_000;

const UI = { show_model_badge: true, show_agent_icon: true, show_branch_pill: true, personify_sessions: false, show_characters: true, inbox_image_thumbs: false } as Record<string, unknown>;

const SENT_AT = NOW - 5 * MIN;
const send = (id: string, at: number) => ({ _id: id, _clientId: id, _isOptimistic: true, role: "user", content: "can you check the deal terms again?", timestamp: at });

const readState = mockInboxStore(() => ({
  machineRoster: [{ device_id: "laptop-here", is_remote: false, platform: "darwin", online: true, last_seen: 1, label: "This laptop" }],
  machineRosterLive: true,
  localDevice: { viewer: "me", deviceId: "laptop-here" },
  currentUser: { _id: "me" },
  teamMembers: [{ _id: "me", name: "Me", email: "me@x.org" }],
  clientState: { ui: UI },
  drafts: {},
  pendingMessages: {
    "c-stuck": [send("m-stuck", SENT_AT)],
    "c-fresh": [send("m-fresh", NOW - 10_000)],
  },
  sessionCommands: {},
  sessionDecisions: {},
  blockedReviveRequestedAt: {},
  conversations: {},
  sessions: {},
}), {
  useTrackedStore: () => readState(),
});

const { SessionCard } = await import("./SessionCard");

const convex = offlineConvexClient("https://example.convex.cloud");
const MODERN = { theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as const;

// The agent finished its turn and sits idle with a live heartbeat; the person
// sent into it five minutes ago and nothing has taken the message.
const base: InboxSession = {
  _id: "c-stuck",
  session_id: "s-stuck",
  agent_type: "claude_code",
  title: "Manuel - Deal Assistant",
  message_count: 12,
  updated_at: NOW - 6 * MIN,
  agent_status_updated_at: NOW - 6 * MIN,
  started_at: NOW - 90 * MIN,
  last_heartbeat: NOW - 0.1 * MIN,
  is_idle: true,
  agent_status: "idle",
  has_pending: true,
  is_connected: true,
  project_path: "/Users/me/src/deals",
  git_root: "/Users/me/src/deals",
  user_id: "me",
  idle_summary: "Summarised the term sheet",
  last_user_message: "can you check the deal terms again?",
} as InboxSession;

const noop = () => {};
function render(overrides: Partial<InboxSession>) {
  return renderToStaticMarkup(
    <ThemeContext.Provider value={MODERN as never}>
      <MemoryRouter>
        <ConvexProvider client={convex}>
          <IdentityPrefsOverride.Provider value={identityPrefsOf(UI)}>
            <SessionCard session={{ ...base, ...overrides } as InboxSession} isActive={false} globalIndex={0} onSelect={noop} onClose={noop} onPin={noop} sessionLabel={null} isFavorite={false} />
          </IdentityPrefsOverride.Provider>
        </ConvexProvider>
      </MemoryRouter>
    </ThemeContext.Provider>,
  );
}

const attr = (html: string, name: string) => html.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
const word = (html: string) => {
  const drawn = html.match(/data-status-word="[^"]*"[^>]*>([^<]*)</)?.[1];
  if (drawn) return drawn;
  const status = attr(html, "data-mc-status") as SessionStatus | null;
  return status ? SESSION_STATUS[status].word : null;
};

describe("a send the agent never took (ct-104848)", () => {
  test("the conversation's bubble offers Resend for it", () => {
    // The same inputs turnBlocks hands pendingBannerState for this message.
    expect(NOW - SENT_AT).toBeGreaterThan(PENDING_IDLE_GRACE_MS);
    expect(pendingBannerState("idle", { retryEligible: true, restartInFlight: false, idleGraceElapsed: true, bootGraceElapsed: true, messageReachedSession: false })).toBe("stuck");
  });

  test("the inbox row does not call that session Working or Sending", () => {
    const html = render({ _id: "c-stuck" });
    expect({ word: word(html), sending: html.includes("Sending") }).toEqual({ word: expect.not.stringMatching(/^Working$/), sending: false });
  });

  test("a send still inside the idle grace keeps saying Sending (guard)", () => {
    const html = render({ _id: "c-fresh", session_id: "s-fresh" });
    expect(word(html)).toBe("Working");
    expect(html).toContain("Sending");
  });
});
