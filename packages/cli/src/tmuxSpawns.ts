import { existsSync, readFileSync } from "node:fs";
import { extractNestedActions, isShellTool } from "@codecast/shared/render";
import { atomicWriteFile } from "./atomicWrite.js";
import type { ParsedMessage } from "./parser.js";
import type { EventEmitter } from "node:events";
import { threadItemToMessage, type ThreadItem } from "./codexAppServer.js";

function shellCommands(source: string, depth = 0): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let quote = "";
  let heredoc = "";
  let wantHeredoc = false;
  const flushWord = () => {
    if (!word) return;
    if (wantHeredoc) { heredoc = word; wantHeredoc = false; }
    words.push(word);
    word = "";
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && /["\\$`]/.test(source[i + 1] || "")) word += source[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") { if (c === "`") word += c; quote = c; continue; }
    if (c === "\\") { word += source[++i] || ""; continue; }
    if (c === "#" && !word) {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end - 1;
      continue;
    }
    if (c === "<" && source[i + 1] === "<") {
      flushWord();
      wantHeredoc = true;
      i += source[i + 2] === "-" ? 2 : 1;
      continue;
    }
    if (/\s|[;&|]/.test(c)) {
      flushWord();
      if (c === "\n" || /[;&|]/.test(c)) {
        if (words.length) commands.push(words);
        words = [];
        if (c === "\n" && heredoc) {
          let end = i + 1;
          while (end < source.length) {
            const next = source.indexOf("\n", end);
            const lineEnd = next < 0 ? source.length : next;
            if (source.slice(end, lineEnd).replace(/^\t+/, "") === heredoc) { i = lineEnd; break; }
            end = lineEnd + 1;
          }
          if (end >= source.length) i = source.length;
          heredoc = "";
        }
      }
    } else word += c;
  }
  flushWord();
  if (words.length) commands.push(words);
  return commands.flatMap(words => {
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")) words = words.slice(1);
    if (depth >= 4 || !/^(?:.*\/)?(?:ba|z|da|k)?sh$/.test(words[0])) return [words];
    for (let at = 1; at < words.length; at++) {
      if (/^-[ceiluvx]+$/.test(words[at]) && words[at].includes("c")) {
        return words[at + 1] ? shellCommands(words[at + 1], depth + 1) : [words];
      }
      if (!/^-[eiluvx]+$|^--(?:noprofile|norc|login)$/.test(words[at])) break;
    }
    return [words];
  });
}

function agentSpawnName(words: string[]): string | undefined {
  let at = 1;
  for (; at < words.length && words[at].startsWith("-"); at++) {
    const option = words[at];
    if (option === "--") { at++; break; }
    if (option === "--codex" || option === "--claude" || /^--(?:runtime|model)=.+/.test(option)) continue;
    if (option === "--runtime" || option === "--model") {
      if (!words[++at] || words[at].startsWith("--")) return undefined;
      continue;
    }
    return undefined;
  }
  return words[at + 1];
}

export function registerAppServerSpawnTracking(
  server: EventEmitter,
  parentForThread: (threadId: string) => string | undefined,
  track: (messages: ParsedMessage[], parent: string) => Promise<void>,
  onError: (err: unknown) => void,
): void {
  server.on("itemStarted", (threadId: string, _turnId: string, item: ThreadItem) => {
    const parent = parentForThread(threadId);
    if (!parent) return;
    const message = threadItemToMessage(item);
    if (message) void track([message], parent).catch(onError);
  });
}

// A fan-out names its sessions in a loop (`tmux new -s lead-$a`), so a
// variable inside a name stands for any run of name characters. A name made
// only of variables says nothing about which session it made, so it is no
// launch; a literal run of three characters ties the pattern to this launch.
function spawnNamePattern(raw: string): string | undefined {
  const name = raw.replace(/\$(?:\{\w+\}|\w+)/g, "*");
  return /^[\w.*-]+$/.test(name) && /[\w.-]{3}/.test(name) ? name : undefined;
}

export function spawnNameMatches(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const source = pattern.split("*").map(part => part.replace(/[.]/g, "\\.")).join("[\\w.-]+");
  return new RegExp(`^${source}$`).test(name);
}

export function tmuxSpawns(messages: readonly ParsedMessage[]): Array<{ name: string; timestamp: number }> {
  const spawns: Array<{ name: string; timestamp: number }> = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      const outer = { name: call.name, input: JSON.stringify(call.input) };
      const nested = extractNestedActions(outer);
      for (const action of nested.length ? nested : [outer]) {
        if (!isShellTool(action.name)) continue;
        const input = JSON.parse(action.input);
        const source = input.command ?? input.cmd;
        if (typeof source !== "string") continue;
        for (const words of shellCommands(source)) {
          let name: string | undefined;
          if (/^(?:.*\/)?agent-spawn(?:\.sh)?$/.test(words[0])) name = agentSpawnName(words);
          if (words[0] === "tmux" && (words[1] === "new-session" || words[1] === "new")) {
            const at = words.indexOf("-s", 2);
            if (at >= 0) name = words[at + 1];
          }
          name = name && spawnNamePattern(name);
          if (name) spawns.push({ name, timestamp: message.timestamp });
        }
      }
    }
  }
  return spawns;
}

type Spawn = { parent: string; timestamp: number };

export class TmuxSpawnRegistry {
  private entries: Record<string, Spawn> | undefined;
  constructor(private file: string) {}

  private load(): Record<string, Spawn> {
    return this.entries ??= Object.assign(Object.create(null), existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {});
  }

  hasEntries(): boolean {
    return Object.keys(this.load()).length > 0;
  }

  // A pane line is "<session name> <pane pid> [<session created, epoch seconds>]".
  parentForPanes(panes: string, pids: readonly number[], startedAt: number): string | undefined {
    for (const line of panes.trim().split("\n")) {
      const [name, pid, created] = line.trim().split(/\s+/);
      if (!pids.includes(Number(pid))) continue;
      const parent = this.parent(name, startedAt, created ? Number(created) * 1000 : undefined);
      if (parent) return parent;
    }
    return undefined;
  }

  record(messages: readonly ParsedMessage[], parent: string): string[] {
    const spawns = tmuxSpawns(messages);
    if (!spawns.length) return [];
    const entries = this.load();
    let changed = false;
    for (const { name, timestamp } of spawns) {
      if ((entries[name]?.timestamp ?? 0) <= timestamp && (entries[name]?.parent !== parent || entries[name]?.timestamp !== timestamp)) {
        entries[name] = { parent, timestamp };
        changed = true;
      }
    }
    if (changed) atomicWriteFile(this.file, JSON.stringify(entries));
    return spawns.map(s => s.name);
  }

  // A tmux name is reused by other agents over time, so an entry claims a
  // transcript only when it is near the recorded launch. "Near" is measured on
  // the tmux session when its creation time is known: a session created at the
  // launch IS the recorded one, and every run inside it belongs to the parent
  // however long it lives. tmux reports whole seconds, hence the slack below.
  parent(name: string, startedAt: number, sessionCreatedAt?: number): string | undefined {
    const launched = sessionCreatedAt === undefined ? startedAt : sessionCreatedAt + 1000;
    const near = (entry: Spawn) => startedAt >= entry.timestamp && launched >= entry.timestamp && launched - entry.timestamp < 5 * 60_000;
    const entries = this.load();
    const exact = entries[name];
    if (exact) return near(exact) ? exact.parent : undefined;
    let best: Spawn | undefined;
    for (const [pattern, entry] of Object.entries(entries)) {
      if (pattern.includes("*") && spawnNameMatches(pattern, name) && near(entry) && entry.timestamp > (best?.timestamp ?? -1)) best = entry;
    }
    return best?.parent;
  }
}
