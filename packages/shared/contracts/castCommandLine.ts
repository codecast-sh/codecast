// Which cast command a shell line runs, with the shell around it taken off.
//
// The conversation view draws a cast command as a card, and the server keeps
// the rows a clean thread needs by the same reading (cleanThreadRows), so both
// ask here. What each command's arguments mean stays with the view
// (web components/castCommand).

// Agents routinely prefix a command with `cd <dir>;` or `cd <dir> &&` to run it
// from the repo root (e.g. `cd /repo; cast send jx7abcd "hi"`). Strip that leading
// prefix so command detection sees the bare command — otherwise a start-anchored
// `^cast` match misses and the command falls back to a raw shell render.
export function stripCdPrefix(cmd: string): string {
  return cmd.replace(/^cd\s+\S+\s*[;&]+\s*/, "");
}

// Unwrap `bash -c '<cmd>'` / `sh -c "<cmd>"` style wrappers down to the inner command.
export function unwrapShellCommand(cmd: string): string {
  const m =
    cmd.match(/^(?:\/bin\/)?(?:ba)?sh\s+-\S+\s+'([^']*)'\s*$/) ||
    cmd.match(/^(?:\/bin\/)?(?:ba)?sh\s+-\S+\s+"([^"]*)"\s*$/) ||
    cmd.match(/^(?:\/bin\/)?(?:ba)?sh\s+-\S+\s+(\S+)\s*$/);
  return m ? m[1] : cmd;
}

export interface ParsedCastCommand {
  category: string;
  subcommand: string;
  args: string;
  /** The cast command alone, with the shell furniture around it removed. */
  fullCmd: string;
  /** The whole line the agent ran, exactly as the transcript recorded it. */
  raw: string;
}

// "t"/"p"/"d" are the short spellings, "sched"/"schedule" the pre-rename name of
// `cast trigger` — old transcripts replay them forever, so every reader resolves
// a category through here and sees one name per object kind.
const CAST_CATEGORY_ALIASES: Record<string, string> = {
  t: "task",
  p: "plan",
  d: "doc",
  sched: "trigger",
  schedule: "trigger",
  secrets: "vault",
};

export function normalizeCastCategory(category: string): string {
  return CAST_CATEGORY_ALIASES[category] || category;
}

// `FOO=1 cast …` and `env -u NAME cast …` run cast with a modified environment —
// the command the row describes is still cast (agents lean on this constantly,
// e.g. `CAST_BROWSER_LEGACY=1 cast browser …`). Strip the environment words so
// the start-anchored `^cast` match below still sees the real command.
//
// The value alternatives must be mutually exclusive on their first character:
// a quote is consumed only by its quoted alternative, never by the bare-word
// one. With `\S` in the bare alternative every quote could be read two ways,
// and a segment that fails to match (`T="'a','b',…"` alone, once the `;` split
// leaves nothing after it) backtracked through 2^quotes combinations — a
// 27-item SQL list froze the conversation view for good.
export function stripEnvPrefix(cmd: string): string {
  const assignment = String.raw`[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"])*`;
  const env = cmd.match(
    new RegExp(String.raw`^env(?:\s+-u\s+[A-Za-z_][A-Za-z0-9_]*|\s+--?[A-Za-z-]+|\s+${assignment})*\s+`),
  );
  const rest = env ? cmd.slice(env[0].length) : cmd;
  const bare = rest.match(new RegExp(String.raw`^(?:${assignment}\s+)+`));
  return bare ? rest.slice(bare[0].length) : rest;
}

// `timeout 90 cast …` is a watchdog around the same command, not a different
// one. Strip the guard (GNU `timeout`, homebrew's `gtimeout`, and its flags)
// so the command underneath is the one the row describes.
const TIMEOUT_PREFIX = new RegExp(
  String.raw`^(?:\S*\/)?g?timeout\s+(?:(?:-[sk]\s+\S+|--(?:signal|kill-after)(?:=\S+|\s+\S+)|--preserve-status|--foreground|-[a-z]+)\s+)*\d+(?:\.\d+)?[smhd]?\s+`,
);

export function stripTimeoutPrefix(cmd: string): string {
  const m = cmd.match(TIMEOUT_PREFIX);
  return m ? cmd.slice(m[0].length) : cmd;
}

// Strip every prefix that leaves the command itself unchanged — a `cd`, an
// environment assignment, a `timeout` guard — in any order and any number.
function stripCommandPrefixes(segment: string): string {
  let cmd = segment;
  for (let i = 0; i < 4; i += 1) {
    const next = stripTimeoutPrefix(stripEnvPrefix(stripCdPrefix(cmd))).trim();
    if (next === cmd) break;
    cmd = next;
  }
  return cmd;
}

// Scan past a `$(…)` command substitution or a `` `…` `` one, returning the
// index just after it. The text belongs to the word it sits in, so callers
// copy it through rather than splitting inside it.
function skipSubstitution(source: string, start: number): number {
  if (source[start] === "`") {
    const end = source.indexOf("`", start + 1);
    return end === -1 ? source.length : end + 1;
  }
  let depth = 0;
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

// A heredoc's body is the command's payload, not a following command, so the
// whole thing — marker, body and terminator — stays with the segment that
// opened it. Returns null when `<<` is not actually a heredoc redirect.
function scanHeredoc(source: string, start: number): { text: string; end: number } | null {
  const m = source.slice(start).match(/^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_][\w.-]*))/);
  if (!m) return null;
  const delimiter = m[1] ?? m[2] ?? m[3];
  const newline = source.indexOf("\n", start + m[0].length);
  if (newline === -1) return { text: source.slice(start), end: source.length };
  const lines = source.slice(newline + 1).split("\n");
  let consumed = newline + 1;
  for (const line of lines) {
    consumed += line.length + 1;
    if (line.trim() === delimiter) break;
  }
  const end = Math.min(consumed, source.length);
  return { text: source.slice(start, end), end };
}

/**
 * Split a shell command line into the commands it actually runs. Agents wrap
 * cast in ordinary shell furniture — `2>&1 | tail -1`, `; sleep 2`, one
 * command per line — and the row is still about the cast command inside. The
 * scan respects quotes, command substitution and heredocs, so an operator
 * written inside a message body never splits the command carrying it, and it
 * drops redirects (`2>&1`, `> /tmp/out`) because they are plumbing rather than
 * argv.
 */
export function splitShellSegments(source: string): string[] {
  const segments: string[] = [];
  let cur = "";
  const push = () => {
    const trimmed = cur.trim();
    if (trimmed) segments.push(trimmed);
    cur = "";
  };

  let i = 0;
  while (i < source.length) {
    const ch = source[i];

    if (ch === "'") {
      const end = source.indexOf("'", i + 1);
      const stop = end === -1 ? source.length : end + 1;
      cur += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== '"') j += source[j] === "\\" ? 2 : 1;
      const stop = Math.min(j + 1, source.length);
      cur += source.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "\\") {
      cur += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`" || source.startsWith("$(", i)) {
      const end = skipSubstitution(source, ch === "`" ? i : i + 1);
      cur += source.slice(i, end);
      i = end;
      continue;
    }
    if (source.startsWith("<<", i)) {
      const heredoc = scanHeredoc(source, i);
      if (heredoc) {
        // The terminator line ends the command as well as the body, so what
        // follows it is the next command.
        cur += heredoc.text;
        i = heredoc.end;
        push();
        continue;
      }
    }
    if (ch === ">" || ch === "<") {
      // A redirect and its target are plumbing. `2>&1` glues the file
      // descriptor to the operator, so drop that trailing digit too.
      cur = cur.replace(/(?:^|\s)\d+$/, "");
      i += source[i + 1] === ch ? 2 : 1;
      while (i < source.length && /[\s&]/.test(source[i])) i += 1;
      while (i < source.length && !/[\s;|&<>()]/.test(source[i])) i += 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&" || ch === "\n" || ch === "(" || ch === ")") {
      push();
      while (i < source.length && /[|;&\n()\s]/.test(source[i])) i += 1;
      continue;
    }

    cur += ch;
    i += 1;
  }
  push();
  return segments;
}

// Parse a raw shell command into its cast (category, subcommand, args), tolerating
// a `bash -c` wrapper, a leading `cd <dir>;`/`&&` prefix, leading environment
// words (`FOO=1 …`, `env -u NAME …`), a `timeout <n>` guard, and the pipes,
// redirects and extra commands an agent runs alongside it. The first cast
// command in the line wins — it is the action the row led with. Returns null
// when the line runs no cast command at all.
export function parseCastCommandString(rawCommand: string): ParsedCastCommand | null {
  const raw = rawCommand.trim();
  const line = unwrapShellCommand(raw);
  for (const segment of splitShellSegments(line)) {
    const cmd = stripCommandPrefixes(segment);
    // A browser target flag can sit between the category and the verb
    // (`cast browser --clone do …`); it belongs to the args, not the verb.
    // Only those two, so a flag that IS the command (`cast state --status …`)
    // still reads as one.
    const match = cmd.match(/^cast\s+(\w[\w-]*)((?:\s+--(?:real|clone))*)(?:\s+(\w[\w-]*))?(?:\s+([\s\S]*))?$/);
    if (!match) continue;
    const leadingFlags = match[2].trim();
    const rest = (match[4] || "").trim();
    return {
      category: match[1],
      subcommand: match[3] || "",
      args: [leadingFlags, rest].filter(Boolean).join(" "),
      fullCmd: cmd,
      raw,
    };
  }
  return null;
}

/** The cast command a shell tool's stored input (JSON) runs, or null. */
export function castCommandOfInput(input: string): ParsedCastCommand | null {
  try {
    const { command, cmd } = JSON.parse(input);
    return parseCastCommandString(String(command || cmd || ""));
  } catch {
    return null;
  }
}

/** The cast commands a raw shell command runs, in order, each without the shell around it. */
export function castCommandsIn(rawCommand: string): string[] {
  return splitShellSegments(unwrapShellCommand(rawCommand.trim())).map(stripCommandPrefixes).filter((s) => /^cast\s+\w/.test(s));
}

/** How many cast commands a raw shell command runs. A row leads with the first, and says how many ran beside it. */
export function castCommandCount(rawCommand: string): number {
  return castCommandsIn(rawCommand).length;
}
