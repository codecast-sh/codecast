/** One command a shell call attempts, and the text it was given: its quoted arguments, its heredoc, what was piped to it. */
export interface ShellCommand {
  command: string;
  said: string;
}

/** Where the quote opened at `start` closes, with its text and the commands its `$(…)` parts run. */
function readQuote(text: string, start: number): { end: number; body: string; ran: ShellCommand[] } {
  const quote = text[start];
  const ran: ShellCommand[] = [];
  let i = start + 1;
  for (; i < text.length && text[i] !== quote; i++) {
    if (quote === "'") continue;
    if (text[i] === '\\') i++;
    else if (text.startsWith('$(', i)) {
      const from = i + 2;
      i = closeParen(text, from);
      ran.push(...shellCommands(text.slice(from, i)));
    }
  }
  return { end: i, body: text.slice(start + 1, i), ran };
}

/** The index of the `)` that closes a `$(` whose text starts at `from`. */
function closeParen(text: string, from: number): number {
  let depth = 1;
  let i = from;
  for (; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === "'" || text[i] === '"') i = readQuote(text, i).end;
    else if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) break;
  }
  return i;
}

/** What may stand before the program: shell keywords, assignments, redirects, and programs that run the rest of their arguments. */
const PREFIX = new RegExp(
  `^(?:${[
    String.raw`(?:!|\{|if|then|elif|else|while|until|do|time|exec|command|builtin)\s+`,
    String.raw`\w+\+?=\S*\s+`,
    String.raw`\d*[<>]{1,2}\s*\S+\s+`,
    String.raw`(?:\S*/)?(?:nohup|caffeinate|stdbuf|setsid)\s+(?:-\S+\s+)*`,
    String.raw`(?:\S*/)?env\s+(?:-[uC]\s+\S+\s+|-\S+\s+)*`,
    String.raw`(?:\S*/)?nice\s+(?:-n\s+\S+\s+|-\S+\s+)*`,
    String.raw`(?:\S*/)?sudo\s+(?:-[ugCh]\s+\S+\s+|-\S+\s+)*`,
    String.raw`(?:\S*/)?g?timeout\s+(?:-[sk]\s+\S+\s+|-\S+\s+)*\d\S*\s+`,
    String.raw`(?:\S*/)?xargs\s+(?:-[nPILsEd]\s+\S+\s+|-\S+\s+)*`,
  ].join('|')})`,
);

/** A command from its program on: what stands before it dropped, and the program by name rather than path. */
function fromProgram(command: string): string {
  let c = command;
  for (let next = c.replace(PREFIX, ''); next !== c; next = c.replace(PREFIX, '')) c = next;
  return c.replace(/^[^\s=]*\/(?=[^\s/])/, '');
}

const SHELL_STRING = /(?:^|\s)(?:\S*\/)?(?:(?:ba|z|da)?sh\s+(?:-\S+\s+)*-\w*c|eval)\s*$/;
const SHELL_STDIN = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\b/;

/**
 * The commands a shell call attempts, in order, each from its program on
 * (`FOO=1 timeout 60 /opt/bin/cast flow run` is `cast flow run`). Quoted text
 * comes back as an empty pair of quotes, or as the word when it is a single
 * plain word, and a heredoc's body is left out, so a command that a message, a
 * reminder or a note only mentions is not one that ran; `said` holds that text.
 * A string or heredoc handed to a shell (`bash -c "…"`) is read as commands. It
 * reads every call, where splitShellCommand (permissionRules.ts) refuses the
 * ones a rule cannot judge. It reads the text alone: in `false && git push` the
 * push counts, though the shell never reached it.
 */
export function shellCommands(text: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  let now: ShellCommand = { command: '', said: '' };
  let heredocs: { end: string; run: boolean; to: ShellCommand[] }[] = [];
  let cur = '';
  const flush = (piped = false) => {
    const last = now;
    if (cur.trim()) out.push(Object.assign(last, { command: fromProgram(cur.trim().replace(/\s+/g, ' ')) }));
    now = { command: '', said: piped ? last.said : '' };
    if (piped) for (const h of heredocs) if (h.to.includes(last)) h.to.push(now);
    cur = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      cur += text[i + 1] === '\n' ? ' ' : text.slice(i, i + 2);
      i++;
    } else if (c === "'" || c === '"') {
      const q = readQuote(text, i);
      out.push(...q.ran, ...(SHELL_STRING.test(cur) ? shellCommands(q.body) : []));
      now.said += `${q.body}\n`;
      cur += /^[\w./:=@%+,$~-]+$/.test(q.body) ? q.body : c + c;
      i = q.end;
    } else if (c === '#' && /(^|\s)$/.test(cur)) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (text.startsWith('<<<', i)) {
      cur += '<<<';
      i += 2;
    } else if (text.startsWith('<<', i)) {
      const m = /^<<-?\s*(['"\\]?)([\w-]+)\1/.exec(text.slice(i)) ?? /^<<-?\s*\\?()([\w-]+)/.exec(text.slice(i));
      if (!m) {
        cur += c;
        continue;
      }
      heredocs.push({ end: m[2], run: SHELL_STDIN.test(cur), to: [now] });
      i += m[0].length - 1;
    } else if (c === '\n') {
      flush();
      for (const h of heredocs) {
        const body: string[] = [];
        while (i < text.length) {
          const next = text.indexOf('\n', i + 1);
          const row = text.slice(i + 1, next < 0 ? text.length : next);
          i = next < 0 ? text.length : next;
          if (row.trim() === h.end) break;
          body.push(row);
        }
        for (const c of h.to) c.said += `${body.join('\n')}\n`;
        if (h.run) out.push(...shellCommands(body.join('\n')));
      }
      heredocs = [];
    } else if (c === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) {
      cur += c;
    } else if (';&|()`'.includes(c)) flush(c === '|' && text[i + 1] !== '|' && text[i - 1] !== '|');
    else cur += c;
  }
  flush();
  return out;
}

/** The commands a shell call attempts, without what they were given to say. */
export const commandsOf = (text: string): string[] => shellCommands(text).map((c) => c.command);
