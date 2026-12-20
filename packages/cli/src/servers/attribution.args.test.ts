// The argument names COMMAND_ARGS lists are the ones the daemon's handlers read.
//
// attribution.test.ts keeps the table's commands equal to the daemon's switch. This
// keeps its argument names equal to what each handler reads of its arguments, in
// both directions:
//
//  - a handler that reads an id, a path, a cwd, a root, a dir or a target out of its
//    arguments names it in its command's entry (or says below why it names nothing
//    a server owns), so a command cannot start reading a folder with no one saying so;
//  - every name an entry lists is read somewhere by the handler, or by the module the
//    handler hands its arguments to, so a misspelled name does not pass for a check.
//
// A handler that hands the whole argument string to another module (the line_*
// commands, config_list, cloud_live_sync) is read by direction two only: what those
// modules read beyond the entry is covered by their commands' own tests in
// attribution.test.ts, which name each folder the way the web does.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { COMMAND_ARGS } from "./attribute.js";

const SRC = path.join(import.meta.dir, "..");
const daemon = fs.readFileSync(path.join(SRC, "daemon.ts"), "utf-8");
const start = daemon.indexOf("async function executeRemoteCommand(");
const body = daemon.slice(start, daemon.indexOf("\nasync function ", start + 100));

/** The names that mean a session, a conversation, a folder or a pane when a handler reads them. */
const ATTRIBUTING = /^(?:conversation_id|session_id|session_uuid|tmux_session|key|target|(?:.*_)?(?:session|conversation|follow|client)_ids?|(?:.*_)?(?:path|paths|cwd|root|roots|dir|root_dir))$/;

/** Arguments a handler reads under one of those names that name nothing a server owns. */
const NOT_ATTRIBUTING: Record<string, readonly string[]> = {
  // A permission mode ("plan", "acceptEdits"), not a pane.
  set_permission_mode: ["target"],
};

/** Flags that end in "path" and are not one. */
const FLAGS = new Set(["fork_fast_path", "fork_fast_path_strict"]);

/** What a sender may name a command's own session by: every handler resolves it from either, whichever it reads first. */
const OWN_NAMES = new Set(["conversation_id", "session_id"]);

type Block = { commands: string[]; text: string };

/** The handler of every command, with the commands that share one (case labels with no code between them) together. */
function blocks(): Block[] {
  const labels = [...body.matchAll(/^ {6}case "([a-z_]+)":/gm)];
  const out: Block[] = [];
  let pending: string[] = [];
  labels.forEach((m, i) => {
    pending.push(m[1]);
    const from = m.index! + m[0].length;
    const text = body.slice(from, i + 1 < labels.length ? labels[i + 1].index : body.length);
    if (!text.trim()) return;
    out.push({ commands: pending, text });
    pending = [];
  });
  return out;
}

const names = (v: readonly string[] | undefined): string[] => [...(v ?? [])];
const listed = (command: string): Set<string> => {
  const e = COMMAND_ARGS[command] ?? {};
  return new Set([...names(e.own), ...names(e.other), ...names(e.keyed), ...names(e.folders), ...names(e.place), ...names(e.panes), ...names(e.either), ...names(e.argv)]);
};

/** The argument names a handler reads straight off its parsed arguments. */
function directReads(text: string): Set<string> {
  const found = new Set<string>();
  const vars = new Set<string>();
  for (const m of text.matchAll(/\b(\w+)\s*(?::\s*\w+)?\s*=\s*(?:typeof commandArgs === "string" \? )?(?:commandArgs \? )?JSON\.parse\(\s*commandArgs/g)) vars.add(m[1]);
  for (const m of text.matchAll(/const\s*\{([^}]*)\}\s*=\s*[^;\n]*JSON\.parse\(\s*commandArgs/g)) for (const n of destructured(m[1])) found.add(n);
  for (const v of vars) {
    for (const m of text.matchAll(new RegExp(`\\b${v}\\??\\.(\\w+)`, "g"))) found.add(m[1]);
    for (const m of text.matchAll(new RegExp(`\\b${v}\\[["'](\\w+)["']\\]`, "g"))) found.add(m[1]);
    for (const m of text.matchAll(new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${v}\\b`, "g"))) for (const n of destructured(m[1])) found.add(n);
  }
  return found;
}

const destructured = (list: string): string[] => list.split(",").map((p) => p.trim().split(/[:=\s]/)[0]).filter(Boolean);

describe("COMMAND_ARGS holds the argument names the handlers read", () => {
  test("the scan finds the arguments it is meant to (so a quiet scan is not a broken one)", () => {
    const all = blocks();
    const of = (command: string) => directReads(all.find((b) => b.commands.includes(command))!.text);
    expect([...of("resume_session")]).toEqual(expect.arrayContaining(["project_path", "parent_session_id", "conversation_id", "session_id"]));
    expect([...of("config_read")]).toContain("file_path");
    expect([...of("config_create")]).toContain("dir_path");
    expect([...of("merge_back")]).toEqual(expect.arrayContaining(["worktree_path", "target_path"]));
    expect([...of("stream_browser")]).toEqual(expect.arrayContaining(["key", "session_uuid", "tmux_session"]));
    expect([...of("run_cast")]).toContain("cwd");
    expect(all.flatMap((b) => b.commands).length).toBeGreaterThan(55);
  });

  test("a handler that reads an id, a path, a cwd, a root, a dir or a target names it in its command's entry", () => {
    const missing: string[] = [];
    for (const block of blocks()) {
      const reads = [...directReads(block.text)].filter((n) => ATTRIBUTING.test(n) && !FLAGS.has(n));
      for (const command of block.commands) {
        for (const name of reads) {
          if (!listed(command).has(name) && !(NOT_ATTRIBUTING[command] ?? []).includes(name)) missing.push(`${command} reads ${name}`);
        }
      }
    }
    expect(missing, "add each to the command's entry in attribute.ts (or to NOT_ATTRIBUTING here, with why)").toEqual([]);
  });

  test("every name an entry lists is read by its handler, or by the module the handler hands its arguments to", () => {
    const unread: string[] = [];
    for (const block of blocks()) {
      const delegates = [...block.text.matchAll(/import\("(\.\/[^"]+)\.js"\)/g)].map((m) => path.join(SRC, `${m[1]}.ts`)).filter((f) => fs.existsSync(f));
      const haystack = [block.text, ...delegates.map((f) => fs.readFileSync(f, "utf-8"))].join("\n");
      for (const command of block.commands) {
        for (const name of listed(command)) if (!OWN_NAMES.has(name) && !new RegExp(`\\b${name}\\b`).test(haystack)) unread.push(`${command} lists ${name}`);
      }
    }
    expect(unread, "a name no handler reads is a check that never fires: fix the spelling or drop it").toEqual([]);
  });

  test("an entry lists no name twice, and a placed folder is never also a checked one", () => {
    for (const [command, entry] of Object.entries(COMMAND_ARGS)) {
      const all = [...names(entry.own), ...names(entry.other), ...names(entry.keyed), ...names(entry.folders), ...names(entry.place), ...names(entry.panes), ...names(entry.either)];
      expect(new Set(all).size, command).toBe(all.length);
    }
  });
});
