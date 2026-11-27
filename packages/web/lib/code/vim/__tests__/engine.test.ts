import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { installDom } from "./dom";

installDom();
const { mount, recordCommands, installHarness } = await import("./harness");
installHarness();

const { parseVimrc } = await import("../parse");
const { applyVimConfig } = await import("../apply");
const { onVimModeChange } = await import("../mode");
const { flushPendingKeys, hasPendingKeys } = await import("../keyLayer");
const { offerClipboardText } = await import("../clipboard");
const { vimOptionsExtension, readVimEditorOptions } = await import("../editorOptions");
const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { indentUnit } = await import("@codemirror/language");
const { CODE_CURSOR_TEXT_VAR } = await import("../../theme");
const { Vim } = await import("@replit/codemirror-vim");
const { withGdefault } = await import("../gdefault");
const { exCompletions } = await import("../complete");
const { registerExCompletionSource } = await import("../completionSource");

const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/${name}`, import.meta.url), "utf8");
const mac = { platform: "mac" } as const;
const apply = (...contents: string[]) => applyVimConfig(parseVimrc(contents.map((content, i) => ({ path: `/home/me/vimrc${i}`, content })), mac));

const ALL = [
  "file.save",
  "file.saveAll",
  "file.close",
  "tree.toggle",
  "tree.reveal",
  "quickOpen",
  "tabs.switcher",
  "search.project",
  "search.next",
  "git.diffHead",
  "blame.toggle",
  "focus.left",
  "focus.down",
  "split.right",
  "lsp.definition",
  "lsp.references",
  "lsp.hover",
  "lsp.rename",
  "diagnostic.next",
  "diagnostic.prev",
  "settings.open",
] as const;

describe("a vimrc's maps drive the editor", () => {
  it("runs leader maps, with a leader whose key is also a motion", () => {
    apply(fixture("vimrc.vim"));
    const calls = recordCommands([...ALL]);
    const e = mount("alpha beta\ngamma\n");
    e.keys("'w");
    e.keys("'n");
    e.keys("'f");
    e.keys("<C-p>");
    e.keys("π");
    e.keys("'gd");
    e.keys("'gb");
    e.keys("]q");
    e.keys("'e");
    expect(calls.map((c) => c.id)).toEqual([
      "file.save",
      "tree.toggle",
      "tree.reveal",
      "quickOpen",
      "tabs.switcher",
      "git.diffHead",
      "blame.toggle",
      "search.next",
      "settings.open",
    ]);
    expect(e.doc).toBe("alpha beta\ngamma\n");
  });

  it("passes the word under the cursor to project search", () => {
    apply(fixture("vimrc.vim"));
    const calls = recordCommands(["search.project"]);
    const e = mount("const needle = 1;\n");
    e.cursorTo(8);
    e.keys("'g");
    e.keys("'*");
    expect(calls.map((c) => c.args)).toEqual([
      { query: "needle", regex: true },
      { query: "needle", regex: true },
    ]);
  });

  it("maps macOS option-key glyphs as the characters they are", () => {
    apply(fixture("vimrc.vim"));
    const calls = recordCommands(["focus.left", "focus.down"]);
    const e = mount("x\n");
    e.keys("˙∆");
    expect(calls.map((c) => c.id)).toEqual(["focus.left", "focus.down"]);
  });

  it("maps <localleader> to Space without losing the Space motion", () => {
    apply(fixture("vimrc.vim"));
    const e = mount("one\ntwo\nthree\n");
    e.keys("2G<Space>x");
    expect(e.doc).toBe("one\nthree\n");
    // A lone Space waits for 'timeoutlen', then moves right.
    e.keys("<Space>");
    expect(e.head).toBe(4);
    flushPendingKeys(e.cm as never);
    expect(e.head).toBe(5);
  });

  it("runs <C-w> window moves and maps onto them under noremap", () => {
    apply(fixture("vimrc.vim"));
    const calls = recordCommands(["focus.left", "split.right"]);
    const e = mount("x\n");
    e.keys("<C-w>h");
    e.keys("'v");
    expect(calls.map((c) => c.id)).toEqual(["focus.left", "split.right"]);
  });

  it("gives every <C-w> second key a window command, never an engine command", () => {
    const ids = ["split.exchange", "split.rotate", "split.equalize", "split.maximize", "split.resize", "split.moveToEdge", "focus.previous", "focus.cycle", "tabs.alternate"] as const;
    apply("");
    const calls = recordCommands([...ids]);
    const e = mount("abc def\nghi\n");
    e.keys("<C-w>x<C-w>r<C-w>=<C-w>_<C-w>|5<C-w><<C-w>><C-w>-3<C-w>+<C-w>H<C-w>J<C-w>p<C-w>w<C-w>W<C-w>t<C-6>");
    // A key with no counterpart is spent too: `<C-w>T` leaves no operator waiting.
    e.keys("<C-w>Tx");
    expect(e.doc).toBe("bc def\nghi\n");
    expect(calls.map((c) => [c.id, c.args])).toEqual([
      ["split.exchange", undefined],
      ["split.rotate", { delta: 1 }],
      ["split.equalize", undefined],
      ["split.maximize", { axis: "height" }],
      ["split.maximize", { axis: "width" }],
      ["split.resize", { axis: "width", by: -5 }],
      ["split.resize", { axis: "width", by: 1 }],
      ["split.resize", { axis: "height", by: -1 }],
      ["split.resize", { axis: "height", by: 3 }],
      ["split.moveToEdge", { edge: "left" }],
      ["split.moveToEdge", { edge: "bottom" }],
      ["focus.previous", undefined],
      ["focus.cycle", { delta: 1 }],
      ["focus.cycle", { delta: -1 }],
      ["focus.cycle", { to: "first" }],
      ["tabs.alternate", undefined],
    ]);
  });

  it("runs a vimrc's maps onto window keys with their counts, and :b# as the alternate file", () => {
    apply("nnoremap <c-q> <C-W>=\nnnoremap <a-up> 5<c-w>-\nnnoremap <a-left> 5<c-w><\nnnoremap <C-j> <C-W>j<C-W>_\nmap Q <c-w>p\nnoremap q :b#<cr>");
    const calls = recordCommands(["split.equalize", "split.resize", "split.maximize", "focus.down", "focus.previous", "tabs.alternate", "quickOpen"]);
    const e = mount("one\ntwo\n");
    e.keys("<C-q><A-Up><A-Left><C-j>Qq");
    e.ex("e#");
    e.ex("bu #");
    expect(e.doc).toBe("one\ntwo\n");
    expect(calls.map((c) => [c.id, c.args])).toEqual([
      ["split.equalize", undefined],
      ["split.resize", { axis: "height", by: -5 }],
      ["split.resize", { axis: "width", by: -5 }],
      ["focus.down", undefined],
      ["split.maximize", { axis: "height" }],
      ["focus.previous", undefined],
      ["tabs.alternate", undefined],
      ["tabs.alternate", undefined],
      ["tabs.alternate", undefined],
    ]);
  });

  it("composes <Plug> commentary maps", () => {
    apply(fixture("vimrc.vim"));
    const e = mount("a\nb\n");
    e.keys("'cc");
    expect(e.doc).toBe("// a\nb\n");
    e.keys("2GV'c");
    expect(e.doc).toBe("// a\n// b\n");
  });

  it("keeps the engine's own keys: Y, visual <, and plain motions", () => {
    apply(fixture("vimrc.vim"));
    const e = mount("    indented line\n");
    e.keys("wYP");
    expect(e.doc).toBe("    indented lineindented line\n");
  });

  it("runs ex aliases from cabbrev and :command", () => {
    apply(fixture("vimrc.vim"));
    const calls = recordCommands(["file.save", "search.project", "file.close"]);
    const e = mount("x\n");
    e.ex("W");
    e.ex("Grep foo bar");
    e.ex("Q");
    expect(calls).toEqual([
      { id: "file.save", args: undefined },
      { id: "search.project", args: { query: "foo bar", regex: true } },
      { id: "file.close", args: undefined },
    ]);
  });

  it("re-applying a changed config removes what the last one added and keeps defaults", () => {
    apply(fixture("vimrc.vim"));
    apply("let mapleader = ','\nnnoremap ,s :w<CR>\n");
    const calls = recordCommands(["file.save", "tree.toggle"]);
    const e = mount("one two\nthree\n");
    e.keys("'n"); // gone: ' is a mark jump again
    e.keys(",s");
    expect(calls.map((c) => c.id)).toEqual(["file.save"]);
    e.keys("ggdd");
    expect(e.doc).toBe("three\n");
    e.ex("W");
    expect(calls.length).toBe(1);
  });

  it("applies the overlay last", () => {
    apply(fixture("vimrc.vim"), fixture("overlay.vim"));
    const calls = recordCommands(["file.save", "file.saveAll"]);
    const e = mount("x\n");
    e.keys("'w");
    expect(calls.map((c) => c.id)).toEqual(["file.saveAll"]);
  });
});

describe("ex adapters typed in the command line", () => {
  it("run workspace commands", () => {
    apply("");
    const calls = recordCommands([...ALL, "file.open", "terminal.toggle", "tabs.next", "tabs.prev", "goto.symbol"]);
    const e = mount("word\n");
    for (const cmd of ["NERDTreeToggle", "Explore", "Telescope find_files", "Buffers", "BTags", "vimgrep /foo\\d/ **/*", "Gvdiffsplit", "bn", "bp", "vs src/a.ts", "terminal", "lua vim.lsp.buf.hover()"]) {
      e.ex(cmd);
    }
    expect(calls.map((c) => [c.id, c.args])).toEqual([
      ["tree.toggle", undefined],
      ["tree.reveal", undefined],
      ["quickOpen", undefined],
      ["tabs.switcher", undefined],
      ["goto.symbol", undefined],
      ["search.project", { query: "foo\\d", regex: true }],
      ["git.diffHead", undefined],
      ["tabs.next", undefined],
      ["tabs.prev", undefined],
      ["file.open", { path: "src/a.ts", split: "right" }],
      ["terminal.toggle", undefined],
      ["lsp.hover", undefined],
    ]);
  });

  it(":Gdiffsplit with a ref diffs against it; without one toggles the diff against HEAD", () => {
    apply("");
    const calls = recordCommands(["git.diffHead", "git.diffAgainst"]);
    const e = mount("x\n");
    for (const cmd of ["Gdiffsplit main", "Gvdiffsplit @merge-base", "Gdiffsplit", "Gdiffsplit HEAD:x"]) e.ex(cmd);
    expect(calls.map((c) => [c.id, c.args])).toEqual([
      ["git.diffAgainst", { ref: "main" }],
      ["git.diffAgainst", { ref: "@merge-base" }],
      ["git.diffHead", undefined],
    ]);
  });

  it(":e refuses a path outside the folder instead of making it a new file there", () => {
    apply("");
    const calls = recordCommands(["file.open"]);
    const e = mount("x\n");
    for (const cmd of ["e ~/notes.ts", "e ../x.ts", "e src/../../x.ts", "e /Users/me/repo/package.json", "e ./src/new.ts"]) e.ex(cmd);
    // The absolute path goes to file.open, which alone knows the root.
    expect(calls.map((c) => c.args?.path)).toEqual(["/Users/me/repo/package.json", "./src/new.ts"]);
    expect(e.view.dom.textContent).toContain("src/../../x.ts leaves this folder");
  });

  it(":wq saves then closes when the shell has no save-and-close", () => {
    apply("");
    const calls = recordCommands(["file.save", "file.close"]);
    mount("x\n").ex("wq");
    expect(calls.map((c) => c.id)).toEqual(["file.save", "file.close"]);
  });
});

const { registerCodeCommands } = await import("../../commands");

describe("the agent's vim ways in", () => {
  /** Each agent command with the lines selected when it ran. */
  function recordAgent() {
    const calls: Array<{ id: string; args: Record<string, unknown> | undefined; lines: [number, number] }> = [];
    const rec = (id: string) => (args: Record<string, unknown> | undefined, ctx: { view?: InstanceType<typeof EditorView> }) => {
      const st = ctx.view!.state;
      const sel = st.selection.main;
      // A linewise selection ends at the next line's start; that line is not in it.
      const end = sel.to > sel.from && st.doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
      calls.push({ id, args, lines: [st.doc.lineAt(sel.from).number, st.doc.lineAt(end).number] });
    };
    registerCodeCommands({ "agent.inlineInstruction": rec("agent.inlineInstruction"), "agent.quoteSelection": rec("agent.quoteSelection") });
    return calls;
  }

  it(":Ask and :Quote act on the line, a typed range, or the visual selection", () => {
    apply("");
    const calls = recordAgent();
    const doc = "one\ntwo\nthree\nfour\n";
    const a = mount(doc);
    a.cursorTo(4);
    a.ex("Ask make this async");
    mount(doc).ex("2,3Quote");
    // (`j` has no layout to move by here, so the visual line is one line.)
    const c = mount(doc);
    c.cursorTo(9);
    c.keys("V");
    c.ex("'<,'>Ask");
    expect(calls).toEqual([
      { id: "agent.inlineInstruction", args: { text: "make this async" }, lines: [2, 2] },
      { id: "agent.quoteSelection", args: undefined, lines: [2, 3] },
      { id: "agent.inlineInstruction", args: undefined, lines: [3, 3] },
    ]);
  });

  it(":Ask keeps `%` and `#` in its instruction as typed", () => {
    apply("");
    const calls = recordAgent();
    mount("one\n").ex("Ask handle the 50% case and #2");
    expect(calls.map((c) => c.args)).toEqual([{ text: "handle the 50% case and #2" }]);
  });

  it("binds <leader>k and <leader>l in normal and visual mode while the vimrc leaves them free", () => {
    apply("");
    const calls = recordAgent();
    mount("one\ntwo\n").keys("\\k");
    mount("one\ntwo\n").keys("V\\l");
    expect(calls.map((c) => [c.id, c.lines])).toEqual([
      ["agent.inlineInstruction", [1, 1]],
      ["agent.quoteSelection", [1, 1]],
    ]);
  });

  it("leaves Cmd-K and the leader keys to a vimrc that maps them, or keys they start", () => {
    apply("let mapleader = ','\nnoremap <D-k> <C-W>k\nnnoremap ,kk :w<CR>\nnnoremap ,l :NERDTreeToggle<CR>");
    const calls = recordAgent();
    const ws = recordCommands(["focus.up", "file.save", "tree.toggle"]);
    const e = mount("one\n");
    e.keys("<M-k>");
    e.keys(",kk");
    e.keys(",l");
    expect(ws.map((c) => c.id)).toEqual(["focus.up", "file.save", "tree.toggle"]);
    expect(calls).toEqual([]);
  });

  it("keeps the leader keys under a <Nop> Space leader and a `<` visual map", () => {
    apply("let mapleader = ' '\nnnoremap <Space> <Nop>\nvnoremap < <gv\n");
    const calls = recordAgent();
    const ws = recordCommands(["lsp.rename"]);
    mount("one\ntwo\n").keys("<Space>k");
    mount("one\ntwo\n").keys("V<Space>l");
    mount("one\ntwo\n").keys("<Space>rn");
    expect(calls.map((c) => c.id)).toEqual(["agent.inlineInstruction", "agent.quoteSelection"]);
    expect(ws.map((c) => c.id)).toEqual(["lsp.rename"]);
  });
});

describe("built-in plugins", () => {
  it("surround: ys, yss, cs, ds, visual S, tags", () => {
    apply("");
    const e = mount("foo bar\n");
    e.keys("ysiw)");
    expect(e.doc).toBe("(foo) bar\n");
    e.keys("cs)]");
    expect(e.doc).toBe("[foo] bar\n");
    e.keys("ds]");
    expect(e.doc).toBe("foo bar\n");
    e.keys("yss'");
    expect(e.doc).toBe("'foo bar'\n");
    e.keys("cs'");
    e.type("<em>");
    expect(e.doc).toBe("<em>foo bar</em>\n");
    e.keys("lllldst");
    expect(e.doc).toBe("foo bar\n");
    e.keys("0wviwS{");
    expect(e.doc).toBe("foo { bar }\n");
    e.keys("ds{");
    expect(e.doc).toBe("foo bar\n");
  });

  it("surround waits out ys without breaking y, c and d", () => {
    apply("");
    const e = mount("one two\nthree\n");
    e.keys("yiwP");
    expect(e.doc).toBe("oneone two\nthree\n");
    e.keys("0dw");
    expect(e.doc).toBe("two\nthree\n");
    e.keys("dd");
    expect(e.doc).toBe("three\n");
    e.keys("cw");
    e.insert("x");
    e.keys("<Esc>");
    expect(e.doc).toBe("x\n");
  });

  it("commentary: gcc, gc{motion}, visual gc", () => {
    apply("");
    const e = mount("a\nb\nc\n");
    e.keys("gcc");
    expect(e.doc).toBe("// a\nb\nc\n");
    e.keys("gcc");
    expect(e.doc).toBe("a\nb\nc\n");
    e.keys("gc2G");
    expect(e.doc).toBe("// a\n// b\nc\n");
    e.keys("ggV2Ggc");
    expect(e.doc).toBe("a\nb\nc\n");
  });

  it("text objects: ae/ie and ii/ai", () => {
    apply("");
    const e = mount("def f():\n    a = 1\n\n    b = 2\nprint()\n");
    e.keys("2Gdii");
    expect(e.doc).toBe("def f():\nprint()\n");
    const f = mount("\n\nx\ny\n\n");
    f.keys("yie");
    f.keys("G");
    expect(f.doc).toBe("\n\nx\ny\n\n");
    f.keys("dae");
    expect(f.doc).toBe("");
  });

  it("binds gd, gr, K, [d, ]d and <leader>rn unless the vimrc claims them", () => {
    apply("let mapleader = ' '\nnnoremap K :w<CR>\n");
    const calls = recordCommands(["lsp.definition", "lsp.references", "lsp.hover", "diagnostic.prev", "diagnostic.next", "lsp.rename", "file.save"]);
    const e = mount("x\n");
    e.keys("gdgrK[d]d<Space>rn");
    expect(calls.map((c) => c.id)).toEqual(["lsp.definition", "lsp.references", "file.save", "diagnostic.prev", "diagnostic.next", "lsp.rename"]);
  });

  it("runs a map from a cached config, whose translation never ran in this page", () => {
    // A cached parse is applied as is: nothing has named its command keys yet.
    applyVimConfig({
      sources: [{ path: "/home/me/vimrc", directives: [{ line: 1, text: "nmap ga <Plug>(x)", status: "applied", detail: "", effects: [{ kind: "map", context: "normal", lhs: "ga", rhs: "<CcAgentNewSession>", noremap: false, nowait: false }] }] }],
      options: { global: {}, byFiletype: {} },
      leader: "\\",
      localLeader: "\\",
    } as never);
    const calls = recordCommands(["agent.newSession"]);
    const e = mount("x\n");
    e.press("g");
    e.press("a");
    expect(calls.map((c) => c.id)).toEqual(["agent.newSession"]);
  });

  it("binds ]c and [c to hunks unless the vimrc claims them", () => {
    apply("");
    const calls = recordCommands(["git.nextHunk", "git.prevHunk"]);
    mount("x\n").keys("]c[c");
    expect(calls.map((c) => c.id)).toEqual(["git.nextHunk", "git.prevHunk"]);
  });

  it("binds do to the hunk revert and leaves d's own motions alone", () => {
    apply("");
    const calls = recordCommands(["git.revertHunk"]);
    const e = mount("one\ntwo\n");
    e.keys("do");
    expect(calls.map((c) => c.id)).toEqual(["git.revertHunk"]);
    e.keys("dd");
    expect(e.doc).toBe("two\n");
  });

  it("gd without a language server jumps to the first use of the word", () => {
    apply("");
    const e = mount("let total = 0;\ntotal += 1;\n");
    e.keys("2Ggd");
    expect(e.head).toBe(4);
  });
});

const directives = (report: ReturnType<typeof apply>) => report.sources.flatMap((s) => s.directives.map((d) => [d.text, d.status, d.detail]));

describe("the report of window keys and chained maps", () => {
  it("names the parts of a map that do nothing here", () => {
    const report = apply(
      [
        "nnoremap <leader>f <C-W>H",
        "nnoremap ,T <C-w>T",
        "nnoremap ≤ :sp<CR>:copen<CR><C-W>_<C-W>T",
        "nnoremap ,de :copen<cr>:q<cr><C-W>_",
        "nnoremap \\m :sp /Users/me/notes/scratch.md<CR>",
      ].join("\n"),
    );
    expect(directives(report).map(([, status, detail]) => [status, detail])).toEqual([
      ["translated", "normal: <leader>f → split.moveToEdge"],
      ["skipped", "<C-w>T isn't here"],
      ["translated", "normal: ≤ → split.down, search.project, split.maximize (<C-w>T isn't here)"],
      ["translated", "normal: ,de → search.project, split.maximize (:q after the quickfix list closes nothing here)"],
      ["translated", "normal: \\m → file.open (inside the open folder only)"],
    ]);
    const calls = recordCommands(["search.project", "split.maximize", "file.close"]);
    mount("x\n").keys(",de");
    expect(calls.map((c) => c.id)).toEqual(["search.project", "split.maximize"]);
  });
});

describe("command-line completion", () => {
  const files = { "src/code.ts": {}, "src/core/a.ts": {}, "src/core/b.ts": {}, "README.md": {}, "my notes.md": {} };

  it("completes command names, paths a folder at a time, and tabs for :b", () => {
    const src = { commands: ["Gvdiffsplit", "Gdiffsplit", "vsplit", "edit"], files, tabs: ["src/code.ts", "README.md"] };
    expect(exCompletions("Gvd", src)).toEqual({ start: 0, items: ["Gvdiffsplit"] });
    expect(exCompletions("e src/co", src)).toEqual({ start: 2, items: ["src/core/", "src/code.ts"] });
    expect(exCompletions("vs src/core/", src)).toEqual({ start: 3, items: ["src/core/a.ts", "src/core/b.ts"] });
    expect(exCompletions("e my", src)).toEqual({ start: 2, items: ["my\\ notes.md"] });
    expect(exCompletions("b read", src)).toEqual({ start: 2, items: ["README.md"] });
    expect(exCompletions("%s/a/b/", src)).toBeNull();
  });

  it("Tab fills in the shared part and lists the rest, then steps through them", () => {
    const off = registerExCompletionSource(() => ({ files: () => files, tabs: () => [] }));
    apply("");
    const e = mount("x\n");
    e.keys(":");
    const dialog = e.view.dom.querySelector<HTMLElement>(".cm-vim-panel")!;
    const input = dialog.querySelector("input")!;
    const tab = (shiftKey = false) => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    input.value = "e src/co";
    tab();
    expect(input.value).toBe("e src/co");
    const strip = () => [...dialog.querySelectorAll(".cm-vim-wild > span")].map((s) => (s.className ? `[${s.textContent}]` : s.textContent));
    expect(strip()).toEqual(["core/", "code.ts"]);
    tab();
    expect(input.value).toBe("e src/core/");
    expect(strip()).toEqual(["[core/]", "code.ts"]);
    tab();
    expect(input.value).toBe("e src/code.ts");
    tab(true);
    expect(input.value).toBe("e src/core/");
    input.dispatchEvent(new (input.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event("input"));
    expect(dialog.querySelector(".cm-vim-wild")).toBeNull();
    input.value = "e src/core/a";
    tab();
    expect(input.value).toBe("e src/core/a.ts");
    off();
  });
});

describe("gdefault", () => {
  it("flips :s's g flag, typed, through a map, inside :g, and back off with :set nogd", () => {
    expect(withGdefault("%s/a/b/")).toBe("%s/a/b/g");
    expect(withGdefault("'<,'>s#a#b#gc")).toBe("'<,'>s#a#b#c");
    expect(withGdefault("s/a\\/x/b")).toBe("s/a\\/x/b/g");
    expect(withGdefault("g/x/s/a/b/")).toBe("g/x/s/a/b/g");
    expect(withGdefault("sort u")).toBe("sort u");

    const report = apply("set gdefault\nnnoremap ,r :%s/a/b/<CR>");
    expect(directives(report)).toEqual([
      ["set gdefault", "applied", ":s replaces every match on a line; /g the first"],
      ["nnoremap ,r :%s/a/b/<CR>", "applied", "normal: ,r"],
    ]);
    const e = mount("a a a\na a a\n");
    e.ex("s/a/b/");
    expect(e.doc).toBe("b b b\na a a\n");
    e.ex("2s/a/b/g");
    expect(e.doc).toBe("b b b\nb a a\n");
    const m = mount("a a\na a\n");
    m.keys(",r");
    expect(m.doc).toBe("b b\nb b\n");
    e.ex("set nogd");
    e.ex("%s/b/c/");
    expect(e.doc).toBe("c b b\nc a a\n");
  });

  it("applies to a line typed at the : prompt, and history keeps it as typed", () => {
    apply("set gd");
    const e = mount("a a a\n");
    e.keys(":");
    const input = e.view.dom.querySelector<HTMLInputElement>(".cm-vim-panel input, input")!;
    input.value = "s/a/b/";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13, bubbles: true }));
    expect(e.doc).toBe("b b b\n");
    const history = (Vim.getVimGlobalState_() as unknown as { exCommandHistoryController: { historyBuffer: string[] } }).exCommandHistoryController.historyBuffer;
    expect(history.at(-1)).toBe("s/a/b/");
    apply("");
  });
});

describe("options and modes", () => {
  it("clipboard=unnamed writes yanks out and pastes newer clipboard text", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => void written.push(t), readText: async () => "" } });
    apply("set clipboard=unnamedplus");
    const e = mount("first\nsecond\n");
    e.keys("yy");
    expect(written).toEqual(["first\n"]);
    offerClipboardText("pasted");
    e.keys("2Gp");
    expect(e.doc).toBe("first\nspastedecond\n");
  });

  it("clipboard=unnamed takes a copy from the state, not the rendered viewport", () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {}, readText: async () => "" } });
    apply("set clipboard=unnamed");
    const doc = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const e = mount(doc);
    e.view.dispatch({ selection: { anchor: 0, head: doc.length } });
    // The DOM selection covers only what is drawn, as it does past the viewport.
    document.getSelection()!.selectAllChildren(e.view.contentDOM.firstChild!);
    e.view.observer.readSelectionRange();
    const data = new Map<string, string>();
    const copy = new window.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: { clearData: () => data.clear(), setData: (t: string, v: string) => data.set(t, v), getData: (t: string) => data.get(t) ?? "" } });
    e.view.contentDOM.dispatchEvent(copy);
    expect(data.get("text/plain")).toBe(doc);
    e.view.dispatch({ changes: { from: 0, to: doc.length, insert: "x\n" }, selection: { anchor: 0 } });
    e.keys("<Esc>p");
    // Linewise, below the cursor line, every character intact.
    expect(e.doc).toBe(`x\n${doc}`);
  });

  it("reports the mode through every change", () => {
    apply("");
    const e = mount("abc\n");
    const modes: string[] = [];
    const off = onVimModeChange(e.view, (m) => modes.push(m));
    for (const key of ["i", "Escape", "v", "V"]) e.press(key);
    e.press("v", { ctrlKey: true });
    for (const key of ["Escape", "d", "Escape", "R", "Escape"]) e.press(key);
    off();
    expect(modes).toEqual(["normal", "insert", "normal", "visual", "visual line", "visual block", "normal", "op-pending", "normal", "replace", "normal"]);
  });

  it("keeps scrolloff out of the scroll margins, which would hide tooltips near the edges", async () => {
    const report = apply("set scrolloff=5 sidescrolloff=3");
    const base = mount("x\n").view.state.facet(EditorView.scrollMargins).length;
    const e = mount("x\n", [vimOptionsExtension(report)]);
    expect(e.view.state.facet(EditorView.scrollMargins).length).toBe(base);
    // The margin lands once the view is measured (jsdom has no height, so y is 0).
    e.view.measure();
    await Promise.resolve();
    expect(e.view.state.facet(EditorView.cursorScrollMargin)).toEqual({ x: 3 * e.view.defaultCharacterWidth, y: 0 });
  });

  it("gives CodeMirror the vimrc's tab size, indent and per-language overrides; :set changes them live", () => {
    const report = apply(fixture("vimrc.vim"));
    const py = EditorState.create({ extensions: vimOptionsExtension(report, "Python") });
    expect(py.tabSize).toBe(4);
    expect(py.facet(indentUnit)).toBe("    ");
    const go = EditorState.create({ extensions: vimOptionsExtension(report, "Go") });
    expect(go.tabSize).toBe(8);
    expect(go.facet(indentUnit)).toBe("\t");
    expect(readVimEditorOptions(go)?.colorColumns).toEqual([]);
    expect(readVimEditorOptions(py)?.colorColumns).toEqual([101]);

    const e = mount("x\n", [vimOptionsExtension(report, "TypeScript")]);
    expect(e.view.state.tabSize).toBe(2);
    e.ex("set ts=3 et sw=3");
    expect(e.view.state.tabSize).toBe(3);
    expect(e.view.state.facet(indentUnit)).toBe("   ");
    e.ex("set nornu");
    expect(readVimEditorOptions(e.view.state)?.lineNumbers).toBe("absolute");
  });
});

describe("review regressions", () => {
  it("a map whose right side starts with its left side runs that key as built in", () => {
    // The engine's recursion guard used to drop the inner O, leaving the rest
    // of the keys to run in normal mode, where they moved and deleted text.
    apply("map O Ox\n");
    const e = mount("one\ntwo\n");
    e.keys("G");
    e.keys("O");
    expect(e.cm.state.vim.insertMode).toBe(true);
    expect(e.doc).toBe("one\ntwo\nx\n");
  });

  it("dedents with V< at once while a <C-c> visual map and a Space leader are set", () => {
    apply('let mapleader = "\\<Space>"\nvnoremap <C-c> "+y\nnnoremap <leader>w :w<CR>\n');
    const e = mount("    foo\n");
    e.keys("V<");
    expect(hasPendingKeys(e.cm as never)).toBe(false);
    expect(e.doc).toBe("  foo\n");
  });

  it("drops held keys when the editor goes away", () => {
    apply("let mapleader = ' '\nnnoremap <leader>w :w<CR>\n");
    const e = mount("one two\n");
    e.keys("<Space>");
    expect(hasPendingKeys(e.cm as never)).toBe(true);
    e.view.destroy();
    expect(hasPendingKeys(e.cm as never)).toBe(false);
  });

  it("opens a command line with its literal < kept and the caret where <Left> put it", () => {
    apply("nnoremap <leader>s :%s/\\<<C-r><C-w>\\>//g<Left><Left>\n");
    const e = mount("foo bar\n");
    e.keys("\\s");
    const input = e.cm.state.dialog?.querySelector("input");
    expect(input?.value).toBe("%s/\\<foo\\>//g");
    expect(input?.selectionStart).toBe("%s/\\<foo\\>/".length);
    expect(input?.selectionEnd).toBe(input?.selectionStart);
  });

  it("an alias over an adapter gives the adapter back when a later config drops it", () => {
    apply("command! Files NERDTreeToggle\ncommand! Gblame Git blame\n");
    const calls = recordCommands(["tree.toggle", "quickOpen", "blame.toggle"]);
    const e = mount("x\n");
    e.ex("Files");
    apply("");
    e.ex("Files");
    e.ex("Gblame");
    expect(calls.map((c) => c.id)).toEqual(["tree.toggle", "quickOpen", "blame.toggle"]);
  });

  it(":w with a file name or a shell command doesn't save the current file", () => {
    const report = apply("nnoremap <leader>W :w !sudo tee % > /dev/null<CR>\n");
    expect(report.sources[0].directives[0]).toMatchObject({ status: "skipped", detail: "runs a shell command" });
    const calls = recordCommands(["file.save"]);
    const e = mount("x\n");
    e.ex("w! other.txt");
    e.ex("w !sudo tee > /dev/null %");
    e.ex("w");
    expect(calls.length).toBe(1);
  });

  it("gd falls back through words with regex characters from iskeyword", () => {
    const report = apply("set iskeyword+=*\n");
    const e = mount("(def *x* 1)\n(print *x*)\n", [vimOptionsExtension(report)]);
    e.cursorTo(20);
    e.keys("gd");
    expect(e.head).toBe(5);
  });

  it("surround skips brackets inside strings when the language has a parser", async () => {
    const { languages } = await import("@codemirror/language-data");
    const js = await languages.find((l) => l.name === "JavaScript")!.load();
    apply("");
    const e = mount('f(")", x);\n', [js]);
    // A person types long after the parser reached the cursor; a cold
    // parser on a busy test machine may not have.
    const { forceParsing } = await import("@codemirror/language");
    forceParsing(e.view, e.view.state.doc.length, 5000);
    e.cursorTo(7);
    e.keys("ds(");
    expect(e.doc).toBe('f")", x;\n');
  });

  it("clipboard=unnamed reads the clipboard on focus only once allowed, and asks at the first p", async () => {
    let reads = 0;
    const status = { state: "prompt" as PermissionState, onchange: null as null | (() => void) };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {}, readText: async () => (reads++, "outside") } });
    Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => status } });
    const tick = () => new Promise((r) => setTimeout(r, 0));
    apply("set clipboard=unnamed");
    await tick();
    const e = mount("a\n");
    const focus = () => e.view.contentDOM.dispatchEvent(new window.FocusEvent("focus"));
    focus();
    await tick();
    expect(reads).toBe(0);
    e.keys("p");
    await tick();
    expect(reads).toBe(1);
    e.keys("p");
    expect(e.doc).toContain("outside");
    // Granted: focus picks up text copied elsewhere.
    status.state = "granted";
    status.onchange?.();
    focus();
    await tick();
    expect(reads).toBe(2);
  });
});

describe("the block cursor", () => {
  // jsdom has no layout, so vim draws no cell, and its CSSOM drops
  // !important from var() values. Put a cell in vim's own layer the way
  // Piece.adjust does, and read the !important colour rules that match it
  // from the stylesheet text the browser gets: those beat the inline colour.
  // The later matching rule is also the more specific one here.
  const importantColor = (el: Element) => {
    let color: string | undefined;
    const css = Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("\n");
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const m = /(?:^|;)\s*color:\s*([^;]+?)\s*!important/.exec(body);
      if (m && el.matches(selector.trim())) color = m[1];
    }
    return color;
  };
  const cell = (view: { dom: HTMLElement }, inlineColor: string) => {
    const el = document.createElement("div");
    el.className = "cm-fat-cursor cm-cursor-primary";
    el.style.color = inlineColor;
    view.dom.querySelector(".cm-vimCursorLayer")!.appendChild(el);
    return el;
  };
  // CodeMirror notices a focus change on a short timer.
  const focusSettled = () => new Promise((r) => setTimeout(r, 30));

  it("draws the letter in the colour chosen against the cell over a string's syntax colour, and hides it on half cells", async () => {
    const e = mount('const s = "hi";\n');
    e.view.focus();
    await focusSettled();
    expect(e.view.dom.classList.contains("cm-focused")).toBe(true);
    // Strings are --sol-cyan, the block's own hue: the letter never takes it.
    expect(importantColor(cell(e.view, "rgb(42, 161, 152)"))).toBe(`var(${CODE_CURSOR_TEXT_VAR}, var(--sol-bg))`);
    expect(importantColor(cell(e.view, "transparent"))).toBe("transparent");
    e.view.contentDOM.blur();
    await focusSettled();
    expect(e.view.dom.classList.contains("cm-focused")).toBe(false);
    expect(importantColor(cell(e.view, "rgb(42, 161, 152)"))).toBe("transparent");
  });
});
