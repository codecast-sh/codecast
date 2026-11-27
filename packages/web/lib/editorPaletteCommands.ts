// The editor commands the command palette offers while the Files workspace
// has the stage. Each runs through the code command registry
// (lib/code/commands), the same path vim's ex adapters and the editor's keys
// take, so the palette's "Diff vs HEAD" and `:Gdiffsplit` are one code path.

import type { ComponentType } from "react";
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  ArrowUpToLine,
  Columns2,
  CornerDownRight,
  Eye,
  FileSearch,
  GitCompare,
  GitCompareArrows,
  Hash,
  ListTree,
  Undo2,
  Link2,
  MessageSquareCode,
  PencilLine,
  Quote,
  Rows2,
  Search,
  Settings2,
  SquareFunction,
  SquarePlus,
  SquareTerminal,
  SquareX,
  UserSquare2,
  Waypoints,
  X,
} from "lucide-react";
import { codeCommandLabel, runCodeCommand, type CodeCommandId } from "./code/commands";
import type { ShortcutAction } from "../shortcuts/registry";
import { useInboxStore } from "../store/inboxStore";
import { queryNamesPage } from "./navPages";
import { isMac } from "../shortcuts";

export interface EditorPaletteCommand {
  /** Several entries may run one command with different `args`. */
  id: CodeCommandId;
  label: string;
  /** Extra words the palette matches on. */
  keywords: string;
  icon: ComponentType<{ className?: string }>;
  shortcut?: ShortcutAction;
  /** A key the editor itself claims (not an app shortcut), as an Electron
   *  accelerator ("CommandOrControl+L"). */
  editorKey?: string;
  args?: Record<string, unknown>;
}

/** A key unique among the entries (an id can repeat with other args). */
export function editorPaletteKey(cmd: EditorPaletteCommand): string {
  return cmd.args ? `${cmd.id} ${JSON.stringify(cmd.args)}` : cmd.id;
}

/** The name a command shows now: its state-aware name once the editor has
 *  registered one ("Vim: turn on"), else the fixed one. */
export function editorPaletteLabel(cmd: EditorPaletteCommand): string {
  // An entry with its own args names its own variant.
  return (cmd.args ? undefined : codeCommandLabel(cmd.id)) ?? cmd.label;
}

/** With Files focused, the Editor group paints first when the query starts
 *  one of its commands' names ("split", "close", "search", "quote"), above the
 *  app's pane and page commands that share the word. */
export function editorCommandsLead(query: string): boolean {
  return queryNamesPage(EDITOR_PALETTE_COMMANDS.map((c) => ({ page: {}, label: c.label })), query, 4);
}

export const EDITOR_PALETTE_COMMANDS: readonly EditorPaletteCommand[] = [
  { id: "quickOpen", label: "Go to file", keywords: "quick open find file ctrlp fzf", icon: FileSearch, shortcut: "code.quickOpen" },
  { id: "search.project", label: "Search in project", keywords: "grep find text ripgrep", icon: Search, shortcut: "vault.search" },
  { id: "goto.symbol", label: "Go to symbol in file", keywords: "outline function class method @ ctags", icon: ListTree, editorKey: "CommandOrControl+Shift+O" },
  { id: "goto.workspaceSymbol", label: "Go to symbol in project", keywords: "workspace symbol function class # find", icon: SquareFunction, editorKey: "CommandOrControl+Alt+O" },
  { id: "lsp.definition", label: "Go to definition", keywords: "jump declaration gd lsp", icon: CornerDownRight, editorKey: "F12" },
  { id: "lsp.references", label: "Find references", keywords: "usages callers gr lsp", icon: Waypoints, editorKey: "Shift+F12" },
  { id: "lsp.rename", label: "Rename symbol", keywords: "refactor lsp", icon: PencilLine, editorKey: "F2" },
  { id: "goto.line", label: "Go to line", keywords: "jump number :", icon: Hash, editorKey: "Control+G" },
  { id: "nav.back", label: "Go back", keywords: "history previous location jump ctrl-o", icon: ArrowLeft, editorKey: isMac ? "Control+-" : "Alt+Left" },
  { id: "nav.forward", label: "Go forward", keywords: "history next location jump ctrl-i", icon: ArrowRight, editorKey: isMac ? "Control+Shift+-" : "Alt+Right" },
  { id: "git.diffHead", label: "Diff vs HEAD", keywords: "git changes review compare", icon: GitCompare },
  { id: "git.diffHead", label: "Diff against…", keywords: "git compare ref branch sha session base merge", icon: GitCompareArrows, args: { pick: true } },
  { id: "git.diffHead", label: "Diff side by side", keywords: "git compare split two pane", icon: Columns2, args: { layout: "split" } },
  { id: "git.nextHunk", label: "Next change", keywords: "git hunk ]c", icon: ArrowDownToLine, editorKey: "Alt+F5" },
  { id: "git.prevHunk", label: "Previous change", keywords: "git hunk [c", icon: ArrowUpToLine, editorKey: "Shift+Alt+F5" },
  { id: "git.peekHunk", label: "Peek change", keywords: "git hunk old lines show", icon: Eye, editorKey: "CommandOrControl+'" },
  { id: "git.revertHunk", label: "Revert change", keywords: "git hunk undo restore old lines", icon: Undo2 },
  { id: "blame.toggle", label: "Toggle session blame", keywords: "git blame who wrote", icon: UserSquare2 },
  { id: "agent.quoteSelection", label: "Quote selection to session", keywords: "agent ask send composer cmd-l", icon: Quote, editorKey: "CommandOrControl+L" },
  { id: "agent.inlineInstruction", label: "Instruct session here", keywords: "agent edit change prompt cmd-k inline", icon: MessageSquareCode, editorKey: "CommandOrControl+K" },
  { id: "agent.pickSession", label: "Link session", keywords: "agent conversation folder linked choose", icon: Link2 },
  { id: "agent.newSession", label: "New session here", keywords: "agent start conversation folder", icon: SquarePlus },
  { id: "split.right", label: "Split editor right", keywords: "split group side", icon: Columns2, shortcut: "code.splitRight" },
  { id: "split.down", label: "Split editor down", keywords: "split group below", icon: Rows2 },
  { id: "file.close", label: "Close file", keywords: "close tab buffer", icon: X, shortcut: "code.closeTab" },
  { id: "split.close", label: "Close split", keywords: "close group pane", icon: SquareX },
  { id: "vim.toggle", label: "Vim: turn on or off", keywords: "vim mode keys modal", icon: SquareTerminal },
  { id: "settings.open", label: "Editor settings", keywords: "preferences vimrc options language servers", icon: Settings2 },
];

/**
 * Run a palette command once the palette has closed and focus is back in the
 * workspace: a handler reads the focused group, and the palette's input held
 * focus while it was open. Editor settings opens even before the editor chunk
 * has registered its handler.
 */
export function runEditorPaletteCommand(cmd: EditorPaletteCommand): void {
  setTimeout(() => {
    const ran = runCodeCommand(cmd.id, cmd.args, { source: "palette" });
    if (!ran && cmd.id === "settings.open") useInboxStore.getState().openSettingsModal("editor");
  }, 0);
}
