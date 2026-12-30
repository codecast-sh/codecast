/** Where the quote opened at `start` closes, with its text and the commands its `$(…)` parts run. */
function readQuote(text: string, start: number): { end: number; body: string; ran: string[] } {
  const quote = text[start];
  const ran: string[] = [];
  let i = start + 1;
  for (; i < text.length && text[i] !== quote; i++) {
    if (quote === "'") continue;
    if (text[i] === '\\') i++;
    else if (text.startsWith('$(', i)) {
      const from = i + 2;
      i = closeParen(text, from);
      ran.push(...commandsOf(text.slice(from, i)));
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

const SHELL_STRING = /(?:^|\s)(?:\S*\/)?(?:(?:ba|z|da)?sh\s+(?:-\S+\s+)*-\w*c|eval)\s*$/;
const SHELL_STDIN = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\b/;

/**
 * The commands a shell call runs, one entry each. Quoted text comes back as an
 * empty pair of quotes and a heredoc's body is left out, so a command that a
 * message, a reminder or a note only mentions is not one that ran. A string or
 * heredoc handed to a shell (`bash -c "…"`) is read as commands. It reads every
 * call, where splitShellCommand (permissionRules.ts) refuses the ones a rule
 * cannot judge.
 */
export function commandsOf(text: string): string[] {
  const out: string[] = [];
  let heredocs: { end: string; run: boolean }[] = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) out.push(cur.trim().replace(/\s+/g, ' '));
    cur = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      cur += text[i + 1] === '\n' ? ' ' : text.slice(i, i + 2);
      i++;
    } else if (c === "'" || c === '"') {
      const q = readQuote(text, i);
      out.push(...q.ran, ...(SHELL_STRING.test(cur) ? commandsOf(q.body) : []));
      cur += c + c;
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
      heredocs.push({ end: m[2], run: SHELL_STDIN.test(cur) });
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
        if (h.run) out.push(...commandsOf(body.join('\n')));
      }
      heredocs = [];
    } else if (c === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) {
      cur += c;
    } else if (';&|()`'.includes(c)) flush();
    else cur += c;
  }
  flush();
  return out;
}
