// ct-111066: when an agent asks the person to do something outside the app,
// the card's state line must carry the whole ask. In replay rp-38947 the
// Needs-you card read "Codex sign-in on InterGalactic: enter code CTZ-JV90Z at
// https://auth.openai.com/codex/de…": the address the person had to visit was
// cut to one line, so they had to open the conversation to read it.

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { InboxSession } from "../../store/inboxStore";
import { SessionCardView, type SessionCardViewProps } from "./SessionCardView";
import { DEFAULT_IDENTITY_PREFS } from "../../lib/sessionIdentity";

const NOW = Date.UTC(2026, 11, 14, 18, 0);
const noop = () => {};
const URL_TO_VISIT = "https://auth.openai.com/codex/device";

function card(thread_state: string): string {
  const session = {
    _id: "c-ask",
    session_id: "s-ask",
    agent_type: "claude_code",
    title: "Antigravity and Codex setup",
    message_count: 195,
    updated_at: NOW - 60_000,
    is_idle: true,
    has_pending: false,
    project_path: "/Users/me/src/union-mobile",
    git_root: "/Users/me/src/union-mobile",
    user_id: "me",
    thread_state,
    thread_state_status: "blocked",
    thread_state_at: NOW - 60_000,
    thread_state_msg_count: 195,
  } as InboxSession;
  const props: SessionCardViewProps = {
    session,
    isActive: false,
    isFavorite: false,
    now: NOW,
    chrome: { showModelBadge: false, showAgentIcon: false, showBranchPill: false, prefs: DEFAULT_IDENTITY_PREFS },
    liveness: { isLive: false, pendingSend: false, restarting: false, draft: "" },
    viewerId: "me",
    author: null,
    viewers: [],
    spawnedByTitle: null,
    anchorIdentity: null,
    onSelect: noop,
    onPin: noop,
    onClose: noop,
  };
  return renderToStaticMarkup(<MemoryRouter><SessionCardView {...props} /></MemoryRouter>);
}

/** The card's state line: the element that draws the ask. */
function stateLine(markup: string): string {
  const m = markup.match(/<div data-sv-state[^>]*>([\s\S]*?)<\/div>/);
  expect(m).not.toBeNull();
  return m![1];
}

const ASKS = {
  "the ask as the state's first line": `Codex sign-in on InterGalactic: enter code CTZ-JV90Z at ${URL_TO_VISIT}`,
  "the ask on a You: line": `Codex sign-in on InterGalactic is waiting on you\nYou: enter code CTZ-JV90Z at ${URL_TO_VISIT}`,
};

for (const [name, state] of Object.entries(ASKS)) {
  test(`a card waiting on the person shows the whole ask, address included (${name})`, () => {
    const line = stateLine(card(state));
    // The code and the address are both in the line's text...
    expect(line).toContain("CTZ-JV90Z");
    expect(line).toContain(URL_TO_VISIT);
    // ...and nothing in it clips that text to one line with an ellipsis.
    expect(line).not.toMatch(/class="[^"]*\b(truncate|line-clamp-1|whitespace-nowrap)\b/);
  });
}
