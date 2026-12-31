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
// A handler that hands the whole argument string to another module reads nothing
// itself, so the modules it hands it to are listed below (DELEGATES) with every
// argument each reads, and whether that argument names a session, conversation, folder
// or file: a read the table does not list fails, as does a name it calls attributing
// that the command's entry does not list. The line_* commands, config_list and
// cloud_live_sync pass the string on whole: their commands' own tests in
// attribution.test.ts name each folder the way the web does.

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

/** What a module a handler passes its arguments to reads of them. "named" is something a server owns (a session, a conversation, a folder or a file): the command's entry lists it. Anything else says why the argument names none. */
type Delegate = { commands: string[]; file: string; within: string; vars: string[]; reads: Record<string, string> };
const DELEGATES: Delegate[] = [
  { commands: ["cap_publish"], file: "capabilities/kitPublish.ts", within: "runCapPublishCommand", vars: ["args"], reads: {
    kind: "which kind of item", instructions: "named", name: "an item looked up by name in this machine's skill and instruction folders", team_id: "which kit the item goes to", note: "a note on the version",
  } },
  { commands: ["cloud_browser_sync"], file: "cloud/browserSync.ts", within: "parseBrowserSyncArgs", vars: ["parsed"], reads: {
    host_device_id: "a cloud host's device", cdp_port: "a port", origin: "a web site", all: "every site", conversation_id: "named",
  } },
  { commands: ["peer_browser_link"], file: "peer/browserGrant.ts", within: "parsePeerBrowserLinkArgs", vars: ["parsed"], reads: {
    requester_device_id: "the requesting peer device", requester_shared: "whether requester is a shared team host requiring opt-in", token_hash: "sha256 of the peer bridge token", tailnet: "requester tailnet ip and name", conversation_id: "named",
  } },
  { commands: ["peer_browser_exec"], file: "peer/browserExec.ts", within: "parsePeerBrowserExecArgs", vars: ["parsed"], reads: {
    requester_device_id: "the requesting peer device", requester_shared: "whether requester is a shared team host requiring opt-in", argv: "validated cast browser page verb args", expires_at: "deadline after which desktop refuses late execution", conversation_id: "named", session_key: "isolated tab-group key on the peer desktop",
  } },
  { commands: ["vault_capture_signin", "vault_check_signin"], file: "secrets/signin.ts", within: "parseCaptureSigninArgs", vars: ["a"], reads: {
    site: "a web site", name: "a Vault entry's name", team_id: "which Vault", personal: "which Vault", vouch: "a command id", access: "who may use the entry",
  } },
  { commands: ["org_template_bind"], file: "orgTemplateBindCommand.ts", within: "parseBindArgs", vars: ["parsed"], reads: {
    instance: "a template instance's name", instance_key: "its key", dir: "named", workspace: "which workspace", secrets: "sealed values",
  } },
  { commands: ["cloud_host_action"], file: "cloud/hostReports.ts", within: "act", vars: ["args"], reads: {
    host_device_id: "a cloud host's device", action: "what to do to it", image_id: "a machine image", instance_type: "a machine size",
  } },
  { commands: ["agent_tool_setup"], file: "agentToolSetup.ts", within: "parseAgentToolSetupArgs", vars: ["parsed"], reads: { tool: "browser or computer", op: "check or start" } },
  { commands: ["browse_folders"], file: "fs/browseCommand.ts", within: "listFolders", vars: ["args"], reads: {
    op: "which listing", folder: "a folder whose directory names are listed, checked by the handler: a refusal from here would put its name in the log", hidden: "dot folders too", q: "a folder name to look for",
  } },
  { commands: ["set_provider_key"], file: "providerKeyCrypto.ts", within: "applyProviderKeyCommand", vars: ["parsed"], reads: { op: "set or remove", provider: "a model provider", payload: "the sealed key" } },
];

/** The text of the function `within` in a module: from its signature to the closing brace at the same indentation. */
function region(text: string, within: string): string {
  const m = new RegExp(`^( *)(?:export )?(?:async )?(?:function )?${within}\\(`, "m").exec(text);
  if (!m) throw new Error(`${within} is not in the module`);
  const end = text.indexOf(`\n${m[1]}}\n`, m.index);
  return text.slice(m.index, end < 0 ? undefined : end);
}

/** The argument names a function reads off the variables that hold its parsed arguments. */
function readsOf(text: string, vars: string[]): Set<string> {
  const found = new Set<string>();
  for (const v of vars) {
    for (const m of text.matchAll(new RegExp(`\\b${v}\\??\\.(\\w+)`, "g"))) found.add(m[1]);
    for (const m of text.matchAll(new RegExp(`\\b${v}\\[["'](\\w+)["']\\]`, "g"))) found.add(m[1]);
    for (const m of text.matchAll(new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${v}\\b`, "g"))) for (const n of destructured(m[1])) found.add(n);
  }
  return found;
}

const names = (v: readonly string[] | undefined): string[] => [...(v ?? [])];
const listed = (command: string): Set<string> => {
  const e = COMMAND_ARGS[command] ?? {};
  return new Set([...names(e.own), ...names(e.other), ...names(e.keyed), ...names(e.folders), ...names(e.place), ...names(e.panes), ...names(e.either), ...names(e.argv), ...names(e.files)]);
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

  test("a module a handler hands its arguments to reads what the table says, and every name it calls attributing is in the command's entry", () => {
    const wrong: string[] = [];
    for (const d of DELEGATES) {
      const read = readsOf(region(fs.readFileSync(path.join(SRC, d.file), "utf-8"), d.within), d.vars);
      for (const name of read) if (!(name in d.reads)) wrong.push(`${d.file} ${d.within} reads ${name}: say in DELEGATES what it names`);
      for (const name of Object.keys(d.reads)) if (!read.has(name)) wrong.push(`${d.file} ${d.within} no longer reads ${name}`);
      for (const command of d.commands) {
        for (const [name, what] of Object.entries(d.reads)) if (what === "named" && !listed(command).has(name)) wrong.push(`${command} names ${name} (read in ${d.file}) and its entry does not list it`);
      }
    }
    expect(wrong).toEqual([]);
  });

  test("the table's commands are commands, and the scan finds the reads it is meant to", () => {
    for (const d of DELEGATES) for (const command of d.commands) expect(COMMAND_ARGS[command], command).toBeDefined();
    const publish = DELEGATES[0];
    expect([...readsOf(region(fs.readFileSync(path.join(SRC, publish.file), "utf-8"), publish.within), publish.vars)].sort()).toEqual(Object.keys(publish.reads).sort());
  });

  test("an entry lists no name twice, and a placed folder is never also a checked one", () => {
    for (const [command, entry] of Object.entries(COMMAND_ARGS)) {
      const all = [...names(entry.own), ...names(entry.other), ...names(entry.keyed), ...names(entry.folders), ...names(entry.place), ...names(entry.panes), ...names(entry.either)];
      expect(new Set(all).size, command).toBe(all.length);
    }
  });
});
