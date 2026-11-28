// ct-102833: the preview a row's "View image" thumbnail opens showed the image
// alone, so a person who previewed it to decide whether to open the session
// could only close it and hunt for the row again. The preview carries an
// "Open conversation" control that opens the row's conversation the way a row
// click does (the row's onSelect).

import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { InboxSession } from "../../store/inboxStore";
import { DEFAULT_IDENTITY_PREFS } from "../../lib/sessionIdentity";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { SessionCardView } = await import("./SessionCardView");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const NOW = Date.UTC(2026, 8, 30, 18, 0);
const noop = () => {};
const session = {
  _id: "c-thumb-1", session_id: "s1", agent_type: "claude_code", title: "Screenshot review",
  message_count: 12, updated_at: NOW - 60_000, is_idle: true, has_pending: false,
  project_path: "/p", git_root: "/p", user_id: "me", image_preview_url: "https://img.test/a.png",
} as InboxSession;

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

test("a row thumbnail's preview offers Open conversation, which opens the row once and closes", async () => {
  const selected: unknown[] = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root!.render(
    <MemoryRouter>
      <SessionCardView
        session={session}
        isActive={false}
        isFavorite={false}
        now={NOW}
        chrome={{ showModelBadge: false, showAgentIcon: true, showBranchPill: false, prefs: DEFAULT_IDENTITY_PREFS }}
        liveness={{ isLive: false, pendingSend: false, restarting: false, draft: "" }}
        viewerId="me"
        author={null}
        viewers={[]}
        spawnedByTitle={null}
        anchorIdentity={null}
        thumbSrc="https://img.test/a.png"
        onSelect={(...args: unknown[]) => { selected.push(args); }}
        onPin={noop}
        onClose={noop}
      />
    </MemoryRouter>,
  ));

  const thumb = container.querySelector('button[title="View image"]') as HTMLButtonElement | null;
  expect(thumb).not.toBeNull();
  await act(() => { thumb!.click(); });

  const dialog = document.body.querySelector('[role="dialog"][aria-label="Image preview"]') as HTMLElement | null;
  expect(dialog).not.toBeNull();
  const open = [...dialog!.querySelectorAll("button, a")].find(el =>
    /open conversation/i.test(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`),
  ) as HTMLElement | undefined;
  expect(open).toBeDefined();

  await act(() => { open!.click(); });
  expect(selected.length).toBe(1);
  expect(document.body.querySelector('[role="dialog"][aria-label="Image preview"]')).toBeNull();
});
