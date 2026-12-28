// The session card in the Modern style: SessionCard (the container) chooses
// ModernSessionCardView when the theme says Modern, and the view draws three
// lines whose second says the state in the status vocabulary
// (lib/sessionStatus). The markup is checked by what it must carry (the
// attributes other code selects on, the state's word for the section the
// card sits in, one toolbar row, the chips) rather than frozen whole, since
// the primitives it is built from (components/ui) keep their own looks.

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

process.env.TZ = "UTC";
const NOW = Date.UTC(2026, 8, 30, 18, 0);
Date.now = () => NOW;
const MIN = 60_000;

const UI = { show_model_badge: true, show_agent_icon: true, show_branch_pill: true, personify_sessions: false, show_characters: true, inbox_image_thumbs: false } as Record<string, unknown>;

const readState = mockInboxStore(() => ({
  machineRoster: [
    { device_id: "cloud-linux", is_remote: true, platform: "linux", online: false, last_seen: 1, label: "Cloud Linux" },
    { device_id: "laptop-here", is_remote: false, platform: "darwin", online: true, last_seen: 1, label: "This laptop" },
  ],
  machineRosterLive: true,
  localDevice: { viewer: "me", deviceId: "laptop-here" },
  currentUser: { _id: "me" },
  teamMembers: [
    { _id: "me", name: "Ashot Petrosian", email: "a@x.org" },
    { _id: "u-ann", name: "Ann Lee", email: "ann@x.org", avatar_url: null, presence_state: "active", viewing_conversation_id: "c-viewed" },
  ],
  clientState: { ui: UI },
  drafts: { "c-draft": { draft_message: "try the retry budget again" } },
  pendingMessages: {},
  sessionCommands: {},
  sessionDecisions: { d1: { _id: "d1", conversation_id: "c-decide", status: "pending", blocking: true, in_queue: true } },
  blockedReviveRequestedAt: {},
  conversations: {},
  sessions: { "c-lead": { _id: "c-lead", title: "Webhook retry rewrite" } },
  workflowRuns: {
    "r-deploying": { _id: "r-deploying", spawner_conversation_id: "c-deploying", takes_change: true, status: "running", current_node_id: "deploy__wait", node_statuses: [{ node_id: "deploy__wait", started_at: 5, result_preview: "web: dp-19 sending 4a6e413 (2m of 30m)" }], created_at: 10 },
    "r-live": { _id: "r-live", spawner_conversation_id: "c-live", takes_change: true, status: "completed", current_node_id: "exit", workspace: "team:T1", merge: { sha: "a".repeat(40) }, node_statuses: [{ node_id: "deploy__wait", status: "completed" }], created_at: 10 },
  },
  teamDeploys: {
    "dp-19": { _id: "dp-19", short_id: "dp-19", status: "live", target: "web", workspace: "team:T1", sessions: [{ conversation_id: "c-live" }], created_at: 12, live_at: 12 },
  },
}), {
  useTrackedStore: () => readState(),
});

const { SessionCard } = await import("./SessionCard");
const { MARK_BY_ID } = await import("../../lib/marks");

const convex = offlineConvexClient("https://example.convex.cloud");
const MODERN = { theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as const;

// Settled five minutes ago: past the idle grace, inside the status trust TTL.
const base: InboxSession = {
  _id: "c1",
  session_id: "s1",
  agent_type: "claude_code",
  title: "Fix the auth race",
  message_count: 12,
  updated_at: NOW - 5.5 * MIN,
  agent_status_updated_at: NOW - 5.5 * MIN,
  started_at: NOW - 90 * MIN,
  last_heartbeat: NOW - 0.1 * MIN,
  is_idle: true,
  agent_status: "idle",
  has_pending: false,
  is_connected: true,
  project_path: "/Users/me/src/codecast",
  git_root: "/Users/me/src/codecast",
  user_id: "me",
  model: "claude-opus-4-1",
  idle_summary: "Made the retry idempotent behind a lock",
  last_user_message: "make the retry idempotent",
} as InboxSession;

type Props = Record<string, unknown>;
const noop = () => {};

function render(overrides: Partial<InboxSession> & Record<string, unknown>, props: Props = {}) {
  return renderToStaticMarkup(
    <ThemeContext.Provider value={MODERN as never}>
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
      </MemoryRouter>
    </ThemeContext.Provider>,
  );
}

const attr = (html: string, name: string) => html.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
// The state as the card says it: the word when line 2 draws one (who holds a
// wait), else the word its mark stands for (line 2 drops a word the mark says).
const word = (html: string) => {
  const drawn = html.match(/data-status-word="[^"]*"[^>]*>([^<]*)</)?.[1];
  if (drawn) return drawn;
  const status = attr(html, "data-mc-status") as SessionStatus | null;
  return status ? SESSION_STATUS[status].word : null;
};

describe("the Modern session card", () => {
  test("is the Modern view, keeping the attributes other code selects on", () => {
    const html = render({ _id: "c-plain" });
    expect(attr(html, "data-session-id")).toBe("c-plain");
    expect(html).toContain("data-sv-title");
    expect(html).toContain('data-mc="card"');
    expect(html).toContain('role="button"');
    // Not the Classic card's anatomy.
    expect(html).not.toContain("data-sv-meta");
    expect(html).not.toContain("data-sv-body");
    // The title, the time and the line about the work.
    expect(html).toContain("Fix the auth race");
    expect(html).toContain("data-mc-time");
    expect(html).toContain("Made the retry idempotent behind a lock");
    // The prompt the line left out, and the facts the Classic card drew as
    // chips and counts, are in tooltips.
    expect(html).toContain("&gt; make the retry idempotent");
    expect(html).toMatch(/title="Updated [^"]*\n12 messages\nClaude Code · /);
  });

  test("the section the card sits in decides its word", () => {
    expect(word(render({ _id: "c-w", is_idle: false, agent_status: "working" }, { variant: "working" }))).toBe("Working");
    expect(word(render({ _id: "c-n" }, { sectionStatus: "blocked" }))).toBe("Needs you");
    expect(word(render({ _id: "c-d" }, { sectionStatus: "done" }))).toBe("Done");
    expect(word(render({ _id: "c-p" }, { sectionStatus: "dormant" }))).toBe("Sleeping");
    expect(word(render({ _id: "c-s" }, { variant: "stashed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined }))).toBe("Hidden");
    expect(word(render({ _id: "c-k" }, { variant: "dismissed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined }))).toBe("Archived");
  });

  // Under the owners model a wait its agent owner answers files under Working
  // and says who has it: the role by handle, the owning session by title.
  test("an agent-answered wait says With <owner> in Working; off the model it says Working", () => {
    const role = { _id: "r1", short_id: "r1", name: "Growth lead", handle: "growth", avatar: "", status: "active", tenure_kind: "standing" };
    expect(word(render({ _id: "c-role", owners_model: true, owned_by_me: true, org_role_id: "r1", role } as never, { variant: "working" }))).toBe("With @growth");
    expect(word(render({ _id: "c-child", owners_model: true, owner_session_id: "c-lead" } as never, { variant: "working" }))).toBe("With Webhook retry rewrite");
    expect(word(render({ _id: "c-off", org_role_id: "r1", role } as never, { variant: "working" }))).toBe("Working");
  });

  // Since projection v33 such a wait files under Dormant (nothing is producing),
  // and keeps saying who has it there.
  test("an agent-answered wait says With <owner> in Dormant too", () => {
    expect(word(render({ _id: "c-child", owners_model: true, owner_session_id: "c-lead" } as never, { sectionStatus: "dormant" }))).toBe("With Webhook retry rewrite");
  });

  // A done pin the settle classifier overruled files under Needs You, and the
  // card carries the classifier's line, not the pin's claim of delivery.
  test("an overruled done pin shows the action the classifier read", () => {
    const pin = { thread_state: "Found the classes; all done", thread_state_status: "done", thread_state_at: Date.now(), thread_state_msg_count: 12 };
    const html = render({ _id: "c-refuted", ...pin, settle_verdict: "needs_input", settle_ask: { need: "decision", text: "Choose whether to run the class search" }, idle_summary: "Class search findings" }, { sectionStatus: "blocked" });
    expect(html).toContain("Choose whether to run the class search");
    expect(html).toContain("Decision");
    expect(html).not.toContain("Found the classes; all done");
    const stands = render({ _id: "c-stands", ...pin, settle_verdict: "done", idle_summary: "Found the classes" }, { sectionStatus: "done" });
    expect(stands).toContain("Found the classes; all done");
  });

  test("a failure in Needs You says Error and what failed", () => {
    const html = render({ _id: "c-limit", pending_api_error: true, pending_api_error_kind: "limit" }, { sectionStatus: "blocked" });
    expect(word(html)).toBe("Error");
    expect(attr(html, "data-mc-status")).toBe("error");
    expect(html).toContain("Limit");
  });

  test("with no section (Pinned, the flat views) the row's own placement decides", () => {
    expect(word(render({ _id: "c-own-work", is_idle: false, agent_status: "working" }))).toBe("Working");
    expect(word(render({ _id: "c-own-done", settle_verdict: "done" }))).toBe("Done");
    expect(word(render({ _id: "c-own-ask", settle_verdict: "needs_input" }))).toBe("Needs you");
    // A pending `cast decide` (the Decisions section) is an ask.
    expect(word(render({ _id: "c-decide", is_idle: false, agent_status: "working" }))).toBe("Needs you");
    // A blank session coming up.
    expect(word(render({ _id: "c-new", message_count: 0, is_connected: false, started_at: NOW - 5_000, updated_at: NOW - 5_000, idle_summary: undefined, last_user_message: undefined }))).toBe("Starting");
  });

  test("unread is a bar on the left edge and a heavier title; open is the active attribute", () => {
    const unread = render({ _id: "c-unread" }, { isUnread: true });
    expect(unread).toContain("data-mc-unread-bar");
    expect(unread).toContain('data-mc-unread="true"');
    expect(unread).toMatch(/font-semibold text-sol-text/);
    const read = render({ _id: "c-read" });
    expect(read).not.toContain("data-mc-unread-bar");
    const active = render({ _id: "c-open" }, { isActive: true, isUnread: true });
    expect(attr(active, "data-active")).toBe("true");
    // The open card is read: no bar. Its line may run to two lines.
    expect(active).not.toContain("data-mc-unread-bar");
    expect(active).toContain("line-clamp-2");
  });

  test("the toolbar is one row: Pin, Label, then Hide and Done on a live card; a set-aside card offers Restore and its remove", () => {
    const html = render({ _id: "c-tools" });
    const tools = html.slice(html.indexOf("data-mc-tools"));
    expect(tools.match(/aria-label="[^"]*"/g)).toEqual(['aria-label="Pin"', 'aria-label="Label session"', 'aria-label="Hide"', 'aria-label="Done"']);
    expect(tools).not.toMatch(/aria-label="(Stash|Kill|Kill Session)"/);
    expect(html.match(/data-mc-tools/g)).toHaveLength(1);
    expect(html).toMatch(/data-mc-tools[^>]*class="[^"]*flex items-center/);
    const stashed = render({ _id: "c-aside" }, { variant: "stashed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    expect(stashed.slice(stashed.indexOf("data-mc-tools")).match(/aria-label="[^"]*"/g)).toEqual(['aria-label="Restore"', 'aria-label="Done"']);
    const closed = render({ _id: "c-closed" }, { variant: "dismissed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    expect(closed.slice(closed.indexOf("data-mc-tools")).match(/aria-label="[^"]*"/g)).toEqual(['aria-label="Restore"', 'aria-label="Remove from list"']);
    // A row the person closed (not killed) has a Kill there: its X retires it.
    const realClose = render({ _id: "c-close2", inbox_dismissed_at: 5, inbox_closed_at: 5 } as any, { variant: "dismissed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    expect(realClose.slice(realClose.indexOf("data-mc-tools")).match(/aria-label="[^"]*"/g)).toEqual(['aria-label="Restore"', 'aria-label="Done"']);
  });

  test("Hide uses the stash icon, Restore keeps its arrow and Done uses X", () => {
    const kill = (html: string) => { const at = html.indexOf('aria-label="Done"'); return html.slice(at, html.indexOf("</button>", at)); };
    const stashed = render({ _id: "c-aside" }, { variant: "stashed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    const closed = render({ _id: "c-close3", inbox_dismissed_at: 5, inbox_closed_at: 5 } as any, { variant: "dismissed", onRestore: noop, onKill: noop, onClose: undefined, onPin: undefined });
    const live = render({ _id: "c-live" });
    expect(live).toMatch(/aria-label="Hide"[^>]*><svg[^>]*lucide-archive/);
    for (const html of [stashed, closed]) expect(html).toContain("M17 17L7 7M7 7h6M7 7v6");
    for (const html of [live, stashed, closed]) expect(kill(html)).toContain("lucide-x");
  });

  test("the third line: project, branch or PR, task, links, author, comments; none when there is nothing", () => {
    const html = render({
      _id: "c-chips",
      git_branch: "fix/auth-race",
      git_remote_url: "https://github.com/codecast-sh/codecast",
      active_task: { _id: "t1", title: "Dashboard retry UI", short_id: "ct-4102" },
      spawned_by_conversation_id: "c-lead",
      open_comment_threads: 2,
      last_comment_author_id: "u-ann",
      last_comment_author: "Ann Lee",
      user_id: "u-ann",
      author_name: "Ann Lee",
    } as never);
    const chips = [...html.matchAll(/data-mc-chip="([a-z]+)"/g)].map((m) => m[1]);
    expect(chips).toEqual(["project", "branch", "parent", "author", "comments"]);
    expect(html).toContain("data-session-task");
    expect(html).toContain("Webhook retry rewrite");
    expect(html).toContain("fix/auth-race");
    // Under the owners model a session another one only spawned is its peer:
    // no parent link, unless it continues that session (a handoff).
    expect(render({ _id: "c-peer", spawned_by_conversation_id: "c-lead", owners_model: true } as never)).not.toContain('data-mc-chip="parent"');
    expect(render({ _id: "c-handoff", spawned_by_conversation_id: "c-lead", handed_off_from_conversation_id: "c-lead", owners_model: true } as never)).toContain('data-mc-chip="parent"');
    // A row with nothing for the line still renders the empty line, which the
    // stylesheet collapses (:empty).
    const bare = render({ _id: "c-bare", project_path: undefined, git_root: undefined });
    expect(bare).toMatch(/<div data-mc-line3[^>]*><\/div>/);
  });

  test("a card filed under one of the viewer's priorities shows its rank alone, names the title in its label and links to it, at this session", () => {
    const html = render({ _id: "c-named" }, { priorityRank: { rank: 3, workspace: null, shortId: "pri-3", title: "Trusted evals" } });
    const chip = html.slice(html.indexOf("data-mc-line3"));
    const link = chip.match(/<a [^>]*data-priority-chip="pri-3"[^>]*>/)?.[0] ?? "";
    expect(link).toContain('href="/priorities/pri-3?session=c-named"');
    expect(link).toContain('aria-label="Your priority #3: Trusted evals"');
    expect(chip).toContain(">#3</span>");
    expect(chip).not.toContain(">Trusted evals</span>");
  });

  test("the rank also sits on line 1, before the time, which a compact card (Dormant, inbox_compact) keeps", async () => {
    const html = render({ _id: "c-ranked" }, { priorityRank: { rank: 3, workspace: null, shortId: "pri-3", title: "Trusted evals" } });
    const compactRank = html.indexOf("data-mc-compact-rank");
    expect(compactRank).toBeGreaterThan(-1);
    expect(compactRank).toBeLessThan(html.indexOf("data-mc-time"));
    expect(html.slice(compactRank, compactRank + 400)).toContain('data-priority-rank="3"');
    // The third line keeps its chip for the full card.
    expect(html.slice(html.indexOf("data-mc-line3"))).toContain('data-priority-rank="3"');
    // Hidden on a full card, shown where the compact rule hides the third line: under .inbox-compact, which
    // both the Dormant section and the inbox_compact shell class put on the list.
    // min-w-0: shown, it truncates instead of holding the long priority title's full width.
    expect(html.slice(compactRank - 10, compactRank + 60)).toContain('class="hidden min-w-0"');
    const css = await Bun.file(new URL("./modernSessionCard.css", import.meta.url)).text();
    const show = css.slice(css.indexOf("[data-mc-compact-reason],"), css.indexOf("display: inline-flex", css.indexOf("[data-mc-compact-reason],")));
    expect(show).toContain(".modern-style .inbox-compact [data-sv-rail] [data-mc] [data-mc-compact-rank]");
    // The session's title keeps its share of the line; the rank gives way first.
    expect(css).toMatch(/\[data-mc\] \[data-mc-line1\] > \[data-sv-title\] \{\s*min-width: min\(50%, 9rem\);/);
    // A card with no priority has no chip.
    expect(render({ _id: "c-plain-rank" })).not.toContain("data-mc-compact-rank");
  });

  test("a labelled session names its label as a path under its project", () => {
    const chip = (html: string) => { const at = html.indexOf('data-mc-chip="project"'); return html.slice(at, at + 1500); };
    const labelled = chip(render({ _id: "c-label" }, { sessionLabel: "outreach" }));
    expect(labelled).toMatch(/codecast<\/span><span[^>]*>\/<\/span>/);
    expect(labelled).toContain(">outreach<");
    // A label that only repeats the project's name is drawn once.
    expect(chip(render({ _id: "c-same" }, { sessionLabel: "codecast" })).match(/>codecast</g)).toHaveLength(1);
    // No label: the project alone.
    expect(chip(render({ _id: "c-none" }))).not.toContain(">/<");
  });

  test("a nested row (a subagent) reads its own state and keeps to its own facts", () => {
    const html = render({ _id: "c-sub", is_subagent: true, parent_conversation_id: "c-lead", is_idle: false, agent_status: "working" } as never, { variant: "working", underParent: true });
    expect(html).toContain('data-mc="nested"');
    expect(html).toContain('aria-label="Subagent"');
    expect(word(html)).toBe("Working");
    expect(html).not.toContain('data-mc-chip="project"');
  });

  // Its parent not on the list, a subagent is drawn as a card of its own
  // below whatever card precedes it; drawn nested it would read as that
  // card's subagent.
  test("a subagent standing as its own card draws as a full card", () => {
    const html = render({ _id: "c-sub", is_subagent: true, parent_conversation_id: "c-lead", is_idle: false, agent_status: "working" } as never, { variant: "working" });
    expect(html).toContain('data-mc="card"');
    expect(html).not.toContain('data-mc="nested"');
    expect(html).not.toContain('aria-label="Subagent"');
    expect(html).not.toContain("pl-6");
    expect(html).toContain('data-mc-chip="project"');
    expect(word(html)).toBe("Working");
  });

  // Where the card is drawn decides, not what the row is: under its parent's
  // card a subagent whose turn ended is Done; standing as its own card (an
  // escalated wait seats it, or it is open with its parent off the list) it
  // reads the section it sits in.
  test("an owned subagent reads Done under its parent's card and its section standing alone", () => {
    const kid = { _id: "c-owned", is_subagent: true, parent_conversation_id: "c-lead", owners_model: true, owned_by_me: false, owner_session_id: "c-lead", agent_status: undefined, status: "completed" } as never;
    expect(word(render(kid, { variant: "default", underParent: true }))).toBe("Done");
    expect(word(render(kid, { sectionStatus: "blocked" }))).toBe("Needs you");
    expect(word(render(kid, { variant: "working" }))).toBe("With Webhook retry rewrite");
  });

  test("a flow station the person adopted draws as a full card named by its flow", () => {
    const html = render({ _id: "c-station", is_subagent: true, parent_conversation_id: "c-runlog", inbox_adopted_at: NOW - 10 * MIN, flow_name: "Union fix flow", flow_run_id: "run_1" } as never);
    expect(html).not.toContain('data-mc="nested"');
    expect(html).not.toContain('aria-label="Subagent"');
    expect(html).toContain('data-mc-chip="flow"');
    expect(html).toContain("Union fix flow");
  });

  test("its marks are registered: flags, chips and the nested lead name themselves, and the status mark beside its word is labeled", () => {
    const html = render({
      _id: "c-marks",
      is_pinned: true,
      git_branch: "fix/auth-race",
      git_remote_url: "https://github.com/codecast-sh/codecast",
      spawned_by_conversation_id: "c-lead",
      open_comment_threads: 1,
      flow_run_id: "run_1",
      flow_name: "change",
    } as never, { isFavorite: true, priorityRank: { rank: 2, workspace: null } });
    const marks = [...html.matchAll(/data-mark="([^"]+)"( data-mark-labeled="true")?/g)].map((m) => `${m[1]}${m[2] ? " labeled" : ""}`);
    for (const id of ["inbox.favorite", "inbox.pinned", "inbox.priority_rank", "inbox.flow", "git.branch", "inbox.parent", "inbox.comments", "inbox.repo"]) {
      expect(marks).toContain(id);
    }
    // Line 2's mark is labeled only while its word is drawn beside it; the compact lead's copy never is.
    const st = `session.${attr(html, "data-mc-status")}`;
    expect(marks.filter((m) => m.startsWith("session."))).toEqual([st, html.includes("data-status-word=") ? `${st} labeled` : st]);
    // Every mark the card draws is in the registry, so none renders unnamed.
    for (const id of new Set(marks.map((m) => m.split(" ")[0]))) expect(MARK_BY_ID.has(id)).toBe(true);
    // A flag's own native title would double the mark's tooltip.
    expect(html).not.toContain('title="Pinned"');
    const nested = render({ _id: "c-sub-mark", is_subagent: true, parent_conversation_id: "c-lead", is_idle: false, agent_status: "working" } as never, { variant: "working", underParent: true });
    expect(nested).toContain('data-mark="inbox.spawned"');
  });

  test("deploying and live state sits as a toned chip on the right of line 1, shrinks on narrow cards, and is never duplicated on line 3", async () => {
    const deploying = render({ _id: "c-deploying" });
    const dLine1 = deploying.slice(deploying.indexOf("data-mc-line1"), deploying.indexOf("data-mc-line2"));
    const dLine3 = deploying.slice(deploying.indexOf("data-mc-line3"));
    expect(dLine1).toContain('data-session-ship="Deploying"');
    expect(dLine1).toContain('data-tone="working"');
    expect(dLine1).toContain('data-mark="inbox.ship"');
    // Both the Mark wrapper and .ssc must shrink so narrow cards keep the time and marks beside it visible.
    const shipMark = dLine1.match(/<span[^>]*data-mark="inbox\.ship"[^>]*>/)?.[0] ?? "";
    expect(shipMark).toContain("min-w-0");
    expect(shipMark).toContain("shrink");
    expect(shipMark).not.toContain("shrink-0");
    const shipCss = await Bun.file(new URL("../ship/ship.css", import.meta.url)).text();
    const sscRule = shipCss.match(/\.ssc\s*\{[^}]*\}/)?.[0] ?? "";
    expect(sscRule).toContain("flex-shrink: 1");
    expect(sscRule).toContain("min-width: 0");
    expect(dLine1).not.toMatch(/animate-(ping|pulse|spin|bounce)/);
    expect(dLine3).not.toContain('data-mc-chip="ship"');
    const live = render({ _id: "c-live" });
    const lLine1 = live.slice(live.indexOf("data-mc-line1"), live.indexOf("data-mc-line2"));
    expect(lLine1).toContain('data-session-ship="Live"');
    expect(lLine1).toContain('data-tone="ok"');
    expect(lLine1).toContain(`/deploys?team=T1&amp;sha=${"a".repeat(40)}`);
  });

  test("text stays on the type scale", () => {
    const html = render({ _id: "c-scale" }, { isUnread: true, sectionStatus: "blocked" });
    expect(html).not.toMatch(/text-\[(\d|1[01])px\]/);
    expect(html).toContain("text-body");
    expect(html).toContain("text-ui");
    expect(html).toContain("text-meta");
  });
});
