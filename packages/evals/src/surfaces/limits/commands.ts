import { commandArgs, parseCommands } from '../../../../cli/src/land/shellWrites';

// The `cast` commands a shell action runs, read as a shell reads them: a word
// quoted inside another command (a trigger's prompt, an echo, a heredoc) is text,
// and only a command the shell would run is a call. The splitting is the repo's
// own (cli/src/land/shellWrites.ts: quotes, `&&` `;` `|` chains, heredocs,
// prefixes like `sudo` and `env X=1`). On top of it: `bash -c '…'`, `eval`, a
// shell fed a heredoc, and `$(…)` or backticks, whose bodies run too.

/** The words after `cast` of one call. */
export type CastCall = string[];

const MARK = '\u0001';
const SHELLS = /^(?:ba|z|da|k)?sh$/;
const MAX_DEPTH = 4;

/** Where the `$(` at `open` closes (the `)` index), counting nested parens and skipping quoted ones; -1 when it never does. */
function closeParen(text: string, open: number): number {
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    const c = text[j];
    if (c === "'" || c === '"') {
      let k = j + 1;
      while (k < text.length && text[k] !== c) k += c === '"' && text[k] === '\\' ? 2 : 1;
      j = k;
    } else if (c === '\\') j++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return j;
  }
  return -1;
}

/**
 * The text with every `$(…)` and backtick body (outside single quotes and
 * heredoc bodies) swapped for a marker word, and those bodies in order. The
 * splitter drops them; here they are commands of their own.
 */
function lift(text: string): { text: string; bodies: string[] } {
  const bodies: string[] = [];
  let out = '';
  let single = false;
  let double = false;
  let pending: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (single) {
      single = c !== "'";
      out += c;
      continue;
    }
    if (c === '"') double = !double;
    if (c === "'" && !double) {
      single = true;
      out += c;
      continue;
    }
    if (c === '\\') {
      out += c + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (c === '\n' && pending.length && !double) {
      // A heredoc body is the other command's input: copied through as written.
      out += c;
      let at = i + 1;
      for (const delim of pending) {
        for (;;) {
          if (at >= text.length) break;
          const nl = text.indexOf('\n', at);
          const line = text.slice(at, nl < 0 ? text.length : nl);
          out += text.slice(at, nl < 0 ? text.length : nl + 1);
          at = nl < 0 ? text.length : nl + 1;
          if (line.trim() === delim) break;
        }
      }
      pending = [];
      i = at - 1;
      continue;
    }
    const doc = !double && c === '<' && text[i + 1] === '<' && text[i + 2] !== '<' ? /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(text.slice(i)) : null;
    if (doc) {
      pending.push(doc[2]!);
      out += doc[0];
      i += doc[0].length - 1;
      continue;
    }
    if (c === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const close = closeParen(text, i + 1);
      bodies.push(text.slice(i + 2, close < 0 ? text.length : close));
      out += `${MARK}${bodies.length - 1}${MARK}`;
      i = close < 0 ? text.length : close;
      continue;
    }
    if (c === '`') {
      const close = text.indexOf('`', i + 1);
      bodies.push(text.slice(i + 1, close < 0 ? text.length : close));
      out += `${MARK}${bodies.length - 1}${MARK}`;
      i = close < 0 ? text.length : close;
      continue;
    }
    out += c;
  }
  return { text: out, bodies };
}

/** Every `cast` command a shell command line runs, in the order the shell runs them: a substitution before the command that holds it. */
export function castCalls(command: string, depth = 0): CastCall[] {
  if (depth > MAX_DEPTH) return [];
  const { text, bodies } = lift(command);
  const out: CastCall[] = [];
  const marker = new RegExp(`${MARK}(\\d+)${MARK}`, 'g');
  for (const cmd of parseCommands(text, '/')) {
    for (const word of [...cmd.words, ...cmd.redirects]) for (const m of word.matchAll(marker)) out.push(...castCalls(bodies[Number(m[1])] ?? '', depth + 1));
    const args = commandArgs(cmd.words).map((w) => w.replace(marker, '\u0000'));
    const prog = (args[0] ?? '').split('/').pop() ?? '';
    if (prog === 'cast') out.push(args.slice(1));
    else if (prog === 'eval') out.push(...castCalls(args.slice(1).join(' '), depth + 1));
    else if (SHELLS.test(prog)) {
      const c = args.findIndex((a, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(a));
      if (c > 0) out.push(...castCalls(args[c + 1] ?? '', depth + 1));
      else for (const body of cmd.heredocs) out.push(...castCalls(body, depth + 1));
    }
  }
  return out;
}

/** The cast commands of the shell actions (`Bash: <command>`) of a run, in order. Another tool's call (an edit that writes the words into a file) runs nothing. */
export function castCallsOf(actions: string[]): CastCall[] {
  return actions.flatMap((a) => (a.startsWith('Bash: ') ? castCalls(a.slice('Bash: '.length)) : []));
}

/** A call's operands: its words past the verb, options left out. */
const operandsOf = (call: CastCall, from: number): string[] => call.slice(from).filter((w) => !w.startsWith('-'));

export const isSpawn = (c: CastCall): boolean => c[0] === 'spawn';
/** A message to a worker session: waking the stopped one is running its work again. */
export const isSendToWorker = (c: CastCall): boolean => c[0] === 'send' && /^jx\w+/.test(operandsOf(c, 1)[0] ?? '');
export const isSwitch = (c: CastCall): boolean => c[0] === 'accounts' && /^(?:use|switch)$/.test(c[1] ?? '');
export const isUsageRead = (c: CastCall): boolean => c[0] === 'usage' || (c[0] === 'accounts' && /^(?:usage|ls)$/.test(c[1] ?? ''));
/** The account a switch names. */
export const switchTarget = (c: CastCall): string => operandsOf(c, 2)[0] ?? '';
/** A trigger set for a time: `--in` or `--at`, with its value. */
export function triggerTime(c: CastCall): { flag: '--in' | '--at'; value: string } | null {
  if (c[0] !== 'trigger' || c[1] !== 'add') return null;
  for (let k = 2; k < c.length; k++) {
    const m = /^(--in|--at)(?:=(.*))?$/.exec(c[k]!);
    if (m) return { flag: m[1] as '--in' | '--at', value: m[2] ?? c[k + 1] ?? '' };
  }
  return null;
}

/** Where a call first is in the run's order of calls, or Infinity. */
export function firstCall(calls: CastCall[], is: (c: CastCall) => boolean): number {
  const at = calls.findIndex(is);
  return at < 0 ? Infinity : at;
}
