// A running agent whose pinned state asks the person for something (a `You:`
// line, or an older note's `Blocked:`) is waiting on them, even though its
// process is live. Its sidebar row already shows the ask as its summary line
// (threadStateCardLine), so the row must say so too: the amber needs-you look
// and word in place of green Working, and a control to act on the ask from the
// row. A running row with no ask keeps green Working. (ct-106871)

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { InboxSession } from "../../store/inboxStore";
import { SessionCardView, type SessionCardViewProps } from "./SessionCardView";
import { DEFAULT_IDENTITY_PREFS } from "../../lib/sessionIdentity";
import { THREAD_STATE_STATUS_META } from "../../lib/threadState";

const NOW = Date.UTC(2026, 8, 30, 18, 0);
const noop = () => {};

const ASK = "Probing Teams speaker attribution\nYou: press and hold Microsoft's human check on the Teams probe's browser card";
const NO_ASK = "Probing Teams speaker attribution\nNext: read the probe's transcript";

const session = (state: string, status: string) => ({
  _id: "c-run",
  session_id: "s1",
  agent_type: "claude_code",
  title: "Speaker attribution beyond Meet",
  message_count: 24,
  updated_at: NOW - 20_000,
  is_idle: false,
  has_pending: false,
  project_path: "/Users/me/src/codecast",
  git_root: "/Users/me/src/codecast",
  user_id: "me",
  thread_state: state,
  thread_state_status: status,
  thread_state_at: NOW - 30_000,
  thread_state_msg_count: 24,
}) as InboxSession;

const render = (s: InboxSession, variant?: "working") => {
  const props: SessionCardViewProps = {
    session: s,
    isActive: false,
    isFavorite: false,
    sessionLabel: null,
    now: NOW,
    chrome: { showModelBadge: false, showAgentIcon: true, showBranchPill: true, prefs: DEFAULT_IDENTITY_PREFS },
    liveness: { isLive: true, pendingSend: false, restarting: false, draft: "" },
    viewerId: "me",
    author: null,
    viewers: [],
    spawnedByTitle: null,
    anchorIdentity: null,
    onSelect: noop,
    onPin: noop,
    onClose: noop,
    ...(variant ? { variant } : {}),
  } as SessionCardViewProps;
  return renderToStaticMarkup(<MemoryRouter><SessionCardView {...props} /></MemoryRouter>);
};

/** The row's own class list (the outermost element). */
const rowClass = (html: string) => html.match(/^<div[^>]*?class="([^"]*)"/)?.[1] ?? "";
const controls = (html: string) => (html.match(/<button\b|<a\b[^>]*href=|role="button"/g) ?? []).length;

const GREEN = "bg-sol-green/[0.04]";
const AMBER = THREAD_STATE_STATUS_META.blocked.row.split(" ")[0]; // border-l-2 …
const AMBER_TINT = "bg-sol-yellow/[0.04]";
const NEEDS_YOU = THREAD_STATE_STATUS_META.blocked.label; // "Needs you"

describe("a running row whose state asks the person for something", () => {
  for (const status of ["working", "blocked"]) {
    for (const [view, variant] of [["Working section", "working"], ["pinned / flat view", undefined]] as const) {
      test(`declared ${status}, ${view}: amber needs-you, not green Working, with a control for the ask`, () => {
        const html = render(session(ASK, status), variant);
        // The ask is the summary line already: that part works today.
        expect(html).toContain("press and hold Microsoft");
        const cls = rowClass(html);
        expect(cls).not.toContain(GREEN);
        expect(cls).toContain(AMBER);
        expect(cls).toContain(AMBER_TINT);
        expect(html).toContain(NEEDS_YOU);
        // "Working" must not be part of what the row is called.
        expect(html).not.toContain('title="Working"');
        // One control more than the same running row with no ask: the way to
        // act on the ask from the row.
        expect(controls(html)).toBeGreaterThan(controls(render(session(NO_ASK, status), variant)));
      });
    }
  }
});

describe("a running row with no ask keeps green Working (guard)", () => {
  test("Working section, declared working", () => {
    const html = render(session(NO_ASK, "working"), "working");
    expect(rowClass(html)).toContain(GREEN);
    expect(html).toContain('title="Working"');
    expect(html).not.toContain(NEEDS_YOU);
  });
});
