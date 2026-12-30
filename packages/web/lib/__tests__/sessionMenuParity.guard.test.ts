// Everything a session menu can do is in the command menu. Rename and Pin were
// missing there for anyone but a session's owner from 2026-09-04 to
// 2026-12-27, and Mark unread, Move to priority and others never arrived,
// because a new menu item had nothing tying it to the palette. This reads the
// two session menus' own source and fails on an item with no entry below: add
// the command first (lib/paletteActions, or usePaletteSessionCommands in
// ConversationView), then name its key here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (p: string) => readFileSync(join(import.meta.dir, "../..", p), "utf8");
const conversationView = read("components/ConversationView.tsx");
const contextMenus = read("components/menus/ObjectContextMenus.tsx");
const commands = read("lib/paletteActions.ts") + conversationView;

/** What each menu item says, or the component that draws it, to its command. */
const COMMAND: Record<string, string> = {
  "Open": "open", "Open in new tab": "newtab", "Copy session ID": "copy", "Copy ID": "copy", "Copy link": "copylink", "Send to chat": "forward",
  "Mark unread": "session_unread", "Pin session": "session_pin", "Rename": "rename", "Add to favorites": "session_favorite",
  "Label": "bucket", "New label": "bucket", "Change model &amp; effort": "model", "Model, agent, fork, hand off": "agent_switch",
  "Give it a character": "character", "Restore session to inbox": "session_restore", "Stash": "session_stash", "Hide": "session_stash",
  "Dim until something happens": "session_dim", "Snooze": "snooze", "Move to Needs You now": "session_unsnooze", "Defer": "session_defer",
  "Sleeping — a machine wakes it": "session_dormant", "Mark done": "session_done", "Mark needs you": "session_needs_input",
  "Close": "session_close", "Delete session": "session_delete",
  "Copy tmux attach": "view_tmux", "Copy branch": "session_branch", "Copy all messages": "view_copy_all",
  "Copy Claude resume": "view_resume_claude", "Copy Codex resume": "view_resume_codex", "Search in conversation": "view_search",
  "Ask this session": "view_ask", "View density": "view_density", "Open project in editor": "view_editor", "Show thinking": "view_thinking",
  "Enable sticky headers": "view_sticky", "Hide schedule and plan": "view_context", "Hide git diff": "view_diff",
  "Huddle with this session": "view_huddle", "Pin to public profile": "view_profile_pin", "Restart session": "view_restart",
  "View parent conversation": "session_parent", "Handed off from": "view_handed_from", "Continued in": "view_handed_to",
  "Forked from": "view_forked_from", "Branch map": "view_branches",
  "<KillSelection>": "session_kill", "<HandoffToDeviceItem>": "session_phone", "<MoveToWorkspaceSubmenu>": "session_workspace",
  "<SessionMoveToPriority>": "session_priority", "<ForwardCtxItem>": "forward", "<OwnersMenuItem>": "view_owners",
  "<SessionNotifySubmenu>": "session_notify", "<RecapSessionSubmenu>": "session_recap", "<HeaderPinMenuItem>": "view_header_pin",
  "<StopMenuItems>": "view_stop",
};
// Rows that state a fact, and the provider's own actions, which reach the
// palette whole through cloudAgentActions.palette.
const NOT_A_VERB = new Set(["<SessionAccountLine>", "<MenuTarget>", "<ConversationAgeMenuItems>", "<ConversationTaskStatsMenuItem>", "<CloudAgentMenuItems>"]);

const between = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = src.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b);
};

/** The items of one menu: each `<Item …>…</Item>` by its words, each item component by name. */
function itemsOf(src: string, item: string, components: RegExp): string[] {
  const out = [...src.matchAll(components)].map((m) => `<${m[1]}>`);
  for (const m of src.matchAll(new RegExp(`<${item}(?=[\\s>])([\\s\\S]*?)</${item}>`, "g"))) out.push(m[1]!);
  return out;
}
const covered = (found: string) => (found.startsWith("<") && found.endsWith(">") && found in COMMAND ? [COMMAND[found]!]
  : Object.keys(COMMAND).filter((words) => !words.startsWith("<") && found.includes(words)).map((words) => COMMAND[words]!));

describe("session menus and the command menu", () => {
  test("every key named here is a real command", () => {
    for (const key of new Set(Object.values(COMMAND))) expect(commands).toMatch(new RegExp(`(row\\(|key: )"${key}"`));
  });
  test("every right-click item on a session has a command", () => {
    const src = between(contextMenus, "export function SessionMenuItems(", "\n}\n");
    const items = [...itemsOf(src, "CtxItem", /<([A-Z]\w*(?:Submenu|Item|Priority|Selection|Line))[\s/]/g).filter((i) => i !== "<CtxItem>"), ...itemsOf(src, "CtxSubTrigger", /(?!)/g)]
      // The Label submenu's own rows are the labels, which the pick list shows.
      .filter((i) => !i.includes("b.name") && !i.includes("Remove label"));
    expect(items.length).toBeGreaterThan(20);
    expect(items.filter((i) => !NOT_A_VERB.has(i) && !covered(i).length)).toEqual([]);
  });
  test("every item of the header's session menu has a command", () => {
    const src = between(conversationView, "<MenuTarget ids=", "</DropdownMenuContent>");
    const items = [...itemsOf(src, "DropdownMenuItem", /<([A-Z]\w*(?:Submenu|MenuItem|MenuItems))[\s/]/g).filter((i) => i !== "<DropdownMenuItem>"), ...itemsOf(src, "DropdownMenuSubTrigger", /(?!)/g)]
      .filter((i) => !/^\s+disabled>/.test(i));
    expect(items.length).toBeGreaterThan(25);
    expect(items.filter((i) => !NOT_A_VERB.has(i) && !covered(i).length)).toEqual([]);
  });
});
