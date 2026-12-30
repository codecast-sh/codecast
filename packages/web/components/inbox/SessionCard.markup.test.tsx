// The session card's markup, frozen across the container/view split
// (heroFly/ARCHITECTURE.md section 3 item 1). The snapshot was written against
// the card before SessionCardView existed; every case here must keep rendering
// the same bytes, so a later edit that changes the card on purpose updates the
// snapshot and says so in review.
//
// The clock and the zone are pinned, so relative labels ("5m") and the
// absolute times in titles are the same on every run and every machine.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { mockInboxStore } from "../__tests__/mockInboxStore";
import type { InboxSession } from "../../store/inboxStore";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { IdentityPrefsOverride } from "../../hooks/useIdentityPrefs";
import { identityPrefsOf } from "../../lib/sessionIdentity";
import { withTeamRoster } from "../../test-helpers/teamRoster";

process.env.TZ = "UTC";
const NOW = Date.UTC(2026, 8, 30, 18, 0);
Date.now = () => NOW;
const MIN = 60_000;

let LOCAL: { viewer: string; deviceId: string } | null = { viewer: "me", deviceId: "laptop-here" };
const UI = { show_model_badge: true, show_agent_icon: true, show_branch_pill: true, personify_sessions: false, show_characters: true, inbox_image_thumbs: false } as Record<string, unknown>;

const readState = mockInboxStore(() => ({
  machineRoster: [
    { device_id: "cloud-linux", is_remote: true, platform: "linux", online: false, last_seen: 1, label: "Cloud Linux" },
    { device_id: "laptop-here", is_remote: false, platform: "darwin", online: true, last_seen: 1, label: "This laptop" },
    { device_id: "laptop-other", is_remote: false, platform: "darwin", online: true, last_seen: 1, label: "Desk Mac" },
  ],
  machineRosterLive: true,
  localDevice: LOCAL,
  currentUser: { _id: "me" },
  ...withTeamRoster([
    { _id: "me", name: "Ashot Petrosian", email: "a@x.org" },
    { _id: "u-ann", name: "Ann Lee", email: "ann@x.org", avatar_url: null, presence_state: "active", viewing_conversation_id: "c-viewed" },
  ], { clientState: { ui: UI } }),
  drafts: { "c-draft": { draft_message: "try the retry budget again" } },
  pendingMessages: { "c-pending": [{ _id: "pm1", status: "pending", content: "go" }] },
  sessionCommands: {},
  blockedReviveRequestedAt: {},
  conversations: {},
  sessions: {
    "c-lead": { _id: "c-lead", title: "Webhook retry rewrite" },
  },
}), {
  useTrackedStore: () => readState(),
});

const { SessionCard } = await import("./SessionCard");

const convex = offlineConvexClient("https://example.convex.cloud");

const base: InboxSession = {
  _id: "c1",
  session_id: "s1",
  agent_type: "claude_code",
  title: "Fix the auth race",
  message_count: 12,
  updated_at: NOW - 5.5 * MIN,
  started_at: NOW - 90 * MIN,
  is_idle: true,
  has_pending: false,
  project_path: "/Users/me/src/codecast",
  git_root: "/Users/me/src/codecast",
  user_id: "me",
  model: "claude-opus-4-1",
  last_user_message: "make the retry idempotent",
} as InboxSession;

type Props = Record<string, unknown>;
const ROLE = { _id: "r1", short_id: "rl-7", name: "Infra lead", handle: "infra", avatar: "otter", status: "active", tenure_kind: "standing" as const };
const noop = () => {};

// The markup must read the same on every machine. Bun resolves an imported
// image to its absolute path in the checkout, and ICU builds disagree on the
// date and time joiner ("Jan 2 at 3:00 PM" on macOS, "Jan 2, 3:00 PM" on Linux).
const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const portable = (html: string) => html.replaceAll(REPO_ROOT, "<repo>").replace(/(\d) at (\d)/g, "$1, $2");

function render(overrides: Partial<InboxSession>, props: Props = {}) {
  return portable(renderToStaticMarkup(
    <MemoryRouter>
    <ConvexProvider client={convex}>
    <IdentityPrefsOverride.Provider value={identityPrefsOf(UI)}>
      <SessionCard
        session={{ ...base, ...overrides } as InboxSession}
        isActive={false}
        globalIndex={0}
        onSelect={noop}
        onClose={noop}
        onPin={noop}
        sessionLabel={null}
        isFavorite={false}
        {...props}
      />
    </IdentityPrefsOverride.Provider>
    </ConvexProvider>
    </MemoryRouter>,
  ));
}

const CASES: Array<[string, Partial<InboxSession>, Props?]> = [
  ["working", { _id: "c-working", is_idle: false, updated_at: NOW - 0.5 * MIN }, { variant: "working" }],
  ["needs input", {
    _id: "c-blocked",
    thread_state: "Migrating the sync layer\nBlocked: needs a prod key",
    thread_state_status: "blocked",
    thread_state_at: NOW - 3.5 * MIN,
    thread_state_msg_count: 12,
  } as Partial<InboxSession>],
  ["done", {
    _id: "c-done",
    thread_state: "Shipped the retry fix, all four checks green",
    thread_state_status: "done",
    thread_state_at: NOW - 20.5 * MIN,
    thread_state_msg_count: 12,
  } as Partial<InboxSession>],
  ["idle, unread, favorite, labelled", { _id: "c-unread", agent_type: "codex" }, { isUnread: true, isFavorite: true, sessionLabel: "Payments" }],
  ["active", { _id: "c-active" }, { isActive: true }],
  ["pinned", { _id: "c-pinned", is_pinned: true }],
  ["subagent", { _id: "c-sub", is_subagent: true, parent_conversation_id: "c-lead", agent_type: "cursor" } as Partial<InboxSession>, { underParent: true }],
  ["subagent, active, working", { _id: "c-sub2", is_subagent: true, parent_conversation_id: "c-lead", is_idle: false, updated_at: NOW - 0.5 * MIN } as Partial<InboxSession>, { isActive: true, variant: "working", underParent: true }],
  ["trigger sub row", { _id: "c-trig" }, { subRow: "trigger" }],
  ["stashed", { _id: "c-stashed" }, { variant: "stashed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined }],
  ["dismissed", { _id: "c-dismissed" }, { variant: "dismissed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined }],
  ["cloud worktree", { _id: "c-cloud", worktree_name: "cloud-d03aaa", worktree_branch: "codecast/cloud-d03aaa", owner_device_id: "cloud-linux", agent_type: "gemini" } as Partial<InboxSession>],
  ["draft", { _id: "c-draft", _hasDraft: true, message_count: 0, last_user_message: undefined }],
  ["pending send", { _id: "c-pending", has_pending: true }],
  ["assigned ping", { _id: "c-ping", assigned_ping: { by_name: "Ann Lee", note: "Can you take the webhook half?", at: NOW - 7.5 * MIN } }],
  ["spawned by, fork, plan, task, comments", {
    _id: "c-spawned",
    spawned_by_conversation_id: "c-lead",
    forked_from: "c-lead",
    active_plan: { _id: "p1", title: "Webhook retry", short_id: "pl-88" },
    active_task: { _id: "t1", title: "Dashboard retry UI", short_id: "ct-4102" },
    open_comment_threads: 2,
    last_comment_author_id: "u-ann",
    last_comment_author: "Ann Lee",
    last_comment_excerpt: "Is this idempotent?",
    agent_type: "pi",
  } as Partial<InboxSession>, { forkColorKey: "c-lead" }],
  ["teammate's session, viewed", { _id: "c-viewed", user_id: "u-ann", author_name: "Ann Lee" } as Partial<InboxSession>],
  ["session error", { _id: "c-err", session_error: "Agent crashed" }],
  ["role's standing session", {
    _id: "c-role",
    standing_role_id: "r1",
    role: ROLE,
  } as Partial<InboxSession>, { roleSessions: 3 }],
  ["role sub row", { _id: "c-hand", org_role_id: "r1", role: ROLE } as Partial<InboxSession>, { subRow: "role" }],
  ["selected", { _id: "c-sel" }, { isSelected: true }],
  ["selected, active", { _id: "c-sel2" }, { isSelected: true, isActive: true }],
  ["user rest", { _id: "c-rest", user_rest: "done" } as Partial<InboxSession>],
];

describe("SessionCard markup is stable across the view split", () => {
  for (const [name, overrides, props] of CASES) {
    test(name, () => {
      expect(render(overrides, props)).toMatchSnapshot();
    });
  }
});

describe("machine icon beside the title", () => {
  const mark = (owner: string) => render({ _id: `c-on-${owner}`, owner_device_id: owner }).match(/data-sv-device="(\w+)"/)?.[1] ?? null;

  test("cloud machine gets the cloud mark, another machine the small one, this machine none", () => {
    expect(mark("cloud-linux")).toBe("cloud");
    expect(mark("laptop-other")).toBe("elsewhere");
    expect(mark("laptop-here")).toBeNull();
  });

  test("a window that does not know its machine marks only the cloud", () => {
    const was = LOCAL;
    LOCAL = null;
    try {
      expect(mark("cloud-linux")).toBe("cloud");
      expect(mark("laptop-other")).toBeNull();
    } finally {
      LOCAL = was;
    }
  });

  test("the setting turns it off", () => {
    UI.show_device_icon = false;
    try {
      expect(mark("cloud-linux")).toBeNull();
      expect(mark("laptop-other")).toBeNull();
    } finally {
      delete UI.show_device_icon;
    }
  });
});

describe("the live card's toolbar", () => {
  test("Pin, Label, then Hide and Done", () => {
    const html = render({ _id: "c-tools" });
    const tools = html.slice(html.lastIndexOf("data-sv-fade"));
    expect(tools.match(/aria-label="(Pin|Unpin|Label session|Hide|Done|Close|Stash|Kill Session)"/g)).toEqual(['aria-label="Pin"', 'aria-label="Label session"', 'aria-label="Hide"', 'aria-label="Done"']);
  });

  test("a set-aside card keeps its remove and Restore, and offers no Close", () => {
    const html = render({ _id: "c-aside" }, { variant: "stashed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    expect(html).not.toContain('aria-label="Close"');
    expect(html.match(/aria-label="(Restore|Done)"/g)).toEqual(['aria-label="Done"', 'aria-label="Restore"']);
  });
});

describe("the priority chip on a classic card", () => {
  test("a compact card keeps the rank chip: it sits in the meta row, which the compact rule exempts it from hiding", async () => {
    const html = render({ _id: "c-ranked" }, { priorityRank: { rank: 3, workspace: null, shortId: "pri-3", title: "Trusted evals" } });
    const meta = html.slice(html.indexOf("data-sv-meta"));
    // A direct child of the meta row, its first.
    expect(meta).toMatch(/^data-sv-meta[^>]*><span data-priority-rank="3"/);
    const css = await Bun.file(join(import.meta.dir, "../../app/globals.css")).text();
    // The compact rule hides every child of the meta row; the rank is the exception, laid on the one line.
    expect(css).toContain(".inbox-compact [data-sv-rail] :is([data-sv-state], [data-sv-meta], [data-sv-draft]) > * {\n  display: none;");
    const rule = css.slice(css.indexOf(".inbox-compact [data-sv-rail] [data-sv-meta] > [data-priority-rank] {"));
    expect(rule.slice(0, rule.indexOf("}"))).toContain("display: inline-flex;");
    expect(render({ _id: "c-plain" })).not.toContain("data-priority-rank");
  });
});

describe("the owners model on a classic card", () => {
  test("flag off: a role's working session says no With line", () => {
    const html = render({ _id: "c-off", is_idle: false, updated_at: NOW - 0.5 * MIN, org_role_id: "r1", role: ROLE } as never, { variant: "working" });
    expect(html).not.toContain("data-sv-with-owner");
    expect(html).not.toContain("data-card-owners");
  });

  test("flag on: a wait its role answers says With @role", () => {
    const html = render({ _id: "c-on", is_idle: false, updated_at: NOW - 0.5 * MIN, owners_model: true, owned_by_me: true, org_role_id: "r1", role: ROLE } as never, { variant: "working" });
    expect(html).toContain("data-sv-with-owner");
    expect(html).toContain("With @infra");
  });
});

// A quiet row can still store is_unresponsive: true from before the rule
// exempted a subagent inside its parent's process (rowUnresponsive).
describe("one status dot, whatever unresponsive flag the row stored", () => {
  const quiet = { is_idle: true, agent_status: null, last_role_is_user: true, updated_at: NOW - 24 * 60 * MIN } as unknown as Partial<InboxSession>;
  const dots = (html: string) => [...html.matchAll(/title="(Session unresponsive|Message pending|Live|Idle|Working)"/g)].map((m) => m[1]);
  for (const [where, over, props] of [
    ["the full card", {}, {}],
    ["a subagent row", { is_subagent: true, parent_conversation_id: "c-lead" }, { underParent: true }],
  ] as Array<[string, Partial<InboxSession>, Props]>) {
    test(where, () => {
      const finished = { ...quiet, ...over, session_id: "agent-ab12", runs_in_parent: true };
      for (const is_unresponsive of [true, false]) expect(dots(render({ ...finished, is_unresponsive }, props))).toEqual(["Idle"]);
      expect(dots(render({ ...quiet, ...over, session_id: "0b6e2c1a-uuid", runs_in_parent: false, is_unresponsive: true }, props))).toEqual(["Session unresponsive"]);
    });
  }
});

describe("a classic card under Needs You", () => {
  const ask = { settle_verdict: "needs_input", settle_ask: { need: "decision", text: "Pick who pays the new price" } } as Partial<InboxSession>;
  const pin = { thread_state: "Checkout is ready except for one price", thread_state_status: "blocked", thread_state_at: NOW - MIN, thread_state_msg_count: 12 } as Partial<InboxSession>;

  test("leads with the need word and gives the ask two lines", () => {
    const html = render({ _id: "c-ask", ...pin, ...ask }, { sectionStatus: "blocked" });
    expect(html).toMatch(/data-sv-need[^>]*>Decision<\/span><span class="[^"]*line-clamp-2[^"]*">Pick who pays the new price</);
  });

  test("says neither in another section", () => {
    const html = render({ _id: "c-ask-done", ...pin, ...ask, thread_state_status: "working" } as Partial<InboxSession>, { sectionStatus: "working" });
    expect(html).not.toContain("data-sv-need");
    expect(html).not.toContain("Pick who pays the new price");
  });
});
