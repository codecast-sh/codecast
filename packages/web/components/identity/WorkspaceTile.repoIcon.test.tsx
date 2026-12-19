// The session tile draws the repo's icon in place of the letter and keeps the
// agent as a corner badge; with no icon, or a letter choice, it is the tile it
// always was.
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";

// The guess is a storage object: its address resolves through useStorageImageUrl, as an uploaded pick's does.
const real = { ...(await import("../../hooks/useStorageImageUrl")) };
let resolved: string | null | undefined = "https://files.test/api/storage/guessobject1";
mock.module("../../hooks/useStorageImageUrl", () => ({ ...real, useStorageImageUrl: () => resolved }));
const { WorkspaceTile } = await import("./WorkspaceTile");

// The tile reads the store through useSyncExternalStore, and a server render
// reads the store's initial state, so the tile is mounted in a DOM here.
let dom: JSDOM;
beforeAll(() => {
  dom = new JSDOM("<!doctype html><html><body></body></html>");
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node"]) {
    (globalThis as Record<string, unknown>)[key] = (dom.window as unknown as Record<string, unknown>)[key];
  }
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => closeDomWindow(dom));
const mounted = async (el: React.ReactElement): Promise<string> => {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(el); });
  const html = host.innerHTML;
  await act(async () => { root.unmount(); });
  return html;
};

const KEY = "github.com/a/b";
const row = { git_root: "/home/me/dev/codecast", agent_type: "claude_code", git_remote_url: "git@github.com:a/b.git", user_id: "me" };
const put = (over: Record<string, unknown>) => useInboxStore.setState({
  currentUser: { _id: "me" },
  userRepoIcons: { r: { _id: "r", user_id: "me", repo_key: KEY, choice: "guess", has_guess: true, guess_image: "guessobject1", updated_at: 1, ...over } },
} as any);

describe("WorkspaceTile with a repo icon", () => {
  beforeEach(() => {
    resolved = "https://files.test/api/storage/guessobject1";
    useInboxStore.setState({ currentUser: { _id: "me" }, userRepoIcons: {} } as any);
  });

  test("no icon row is the plain tile", async () => {
    const out = await mounted(<WorkspaceTile row={row} />);
    expect(out).not.toContain("data-repo-icon-tile");
    expect(out).toContain("data-cc-mark");
  });

  test("a guessed PNG fills the tile as an <img> of its storage address and the agent moves to a badge", async () => {
    put({});
    const out = await mounted(<WorkspaceTile row={row} />);
    expect(out).toContain("data-repo-icon-tile");
    expect(out).toContain('src="https://files.test/api/storage/guessobject1"');
    expect(out).not.toContain("data:image");
    expect(out).toContain("-bottom-[3px]");
  });

  test("while the guess's address resolves the tile keeps its own mark, and an object that is gone leaves it", async () => {
    put({});
    for (const state of [undefined, null]) {
      resolved = state;
      const out = await mounted(<WorkspaceTile row={row} />);
      expect(out).not.toContain("<img");
      expect(out).toContain("data-cc-mark");
    }
  });

  test("an emoji pick draws the emoji, a glyph pick draws an svg", async () => {
    put({ choice: "emoji:🚀", guess_image: undefined });
    expect(await mounted(<WorkspaceTile row={row} />)).toContain("🚀");
    put({ choice: "glyph:zap", guess_image: undefined });
    const out = await mounted(<WorkspaceTile row={row} />);
    expect(out).toContain("data-repo-icon-tile");
    expect(out).toContain("<svg");
  });

  test("going back to the letter tile draws the plain tile", async () => {
    put({ choice: "letter" });
    expect(await mounted(<WorkspaceTile row={row} />)).not.toContain("data-repo-icon-tile");
  });

  test("a session without a remote never takes a repo's icon", async () => {
    put({});
    expect(await mounted(<WorkspaceTile row={{ ...row, git_remote_url: undefined }} />)).not.toContain("data-repo-icon-tile");
  });

  test("with the agent hidden the tile still shows the icon and no badge", async () => {
    put({});
    const out = await mounted(<WorkspaceTile row={row} showAgent={false} />);
    expect(out).toContain("data-repo-icon-tile");
    expect(out).not.toContain("-bottom-[3px]");
  });
});
