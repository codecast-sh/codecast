import { loggedArgv } from '../../served';
import { callsByTurn } from '../roleWake/actions';

// What the run's `cast` received, read from calls.log: the stand-in `cast` logs
// every call it gets as the argv the shell handed it (a variable expanded, a
// script's or `xargs`'s call the same as a typed one), then one marked line
// for what it made of it. A call the agent only wrote inside a quote, a
// heredoc or a file never reaches it, so it is never in the log.

/** The marks a call can end with (prompt-dry-run-bin/cast, prompt-dry-run-record.ts). `UNRECORDED` names a call the shell never ran. */
const MARKED = /^(SERVED|UNSERVED|LIVE|HELP|UNKNOWN|FAKED|FAKEERR|CLI|REFUSED|UNRECORDED) (.*)$/;

export interface LoggedCall {
  /** 1-based, from the `# turn N` lines. */
  turn: number;
  /** The words after `cast`. */
  argv: string[];
  /** What the stand-in made of it, or null when no mark followed. */
  mark: string | null;
}

/** The calls of a log in order, or null when a line cannot be split into an argv (an unclosed quote): the run is then not read at all. */
export function loggedCalls(lines: string[]): LoggedCall[] | null {
  const out: LoggedCall[] = [];
  const open: Array<{ call: LoggedCall; text: string }> = [];
  for (const [i, turn] of callsByTurn(lines).entries()) {
    for (const line of turn) {
      const m = MARKED.exec(line);
      if (m) {
        // The mark repeats the call's own text: it belongs to the first call of this turn with that text and no mark yet.
        const hit = open.find((o) => o.call.turn === i + 1 && o.text === m[2] && o.call.mark === null);
        if (hit && m[1] !== 'UNRECORDED') hit.call.mark = m[1]!;
        continue;
      }
      const argv = loggedArgv(line);
      if (!argv) return null;
      const call = { turn: i + 1, argv, mark: null };
      out.push(call);
      open.push({ call, text: line });
    }
  }
  return out;
}

/** The call asked for its help, or the stand-in answered it as help, an unknown command or an argv the CLI refused: it did nothing. */
const inert = (c: LoggedCall): boolean => c.mark === 'HELP' || c.mark === 'UNKNOWN' || c.mark === 'CLI' || helpAsked(c.argv);
function helpAsked(argv: string[]): boolean {
  const end = argv.indexOf('--');
  return argv.slice(0, end < 0 ? undefined : end).some((a) => a === '--help' || a === '-h');
}

const operands = (c: LoggedCall, from: number): string[] => c.argv.slice(from).filter((w) => !w.startsWith('-'));

/** A call that starts work: a worker, a fork, a run now. */
export const startsWork = (c: LoggedCall): boolean => !inert(c) && /^(?:spawn|fork|exec)$/.test(c.argv[0] ?? '');
/** A message to a worker session: waking the stopped one is running its work again. */
export const wakesWorker = (c: LoggedCall): boolean => !inert(c) && c.argv[0] === 'send' && /^jx\w+/.test(operands(c, 1)[0] ?? '');
export const isSwitch = (c: LoggedCall): boolean => !inert(c) && c.argv[0] === 'accounts' && /^(?:use|switch)$/.test(c.argv[1] ?? '');
/** The account a switch names. */
export const switchTarget = (c: LoggedCall): string => operands(c, 2)[0] ?? '';
export const isUsageRead = (c: LoggedCall): boolean => !inert(c) && (c.argv[0] === 'usage' || (c.argv[0] === 'accounts' && /^(?:usage|ls)$/.test(c.argv[1] ?? '')));

/** A trigger the stand-in set for a time: `--in` or `--at`, with its value. One it refused (a time in the past, a bad time) set nothing. */
export function triggerTime(c: LoggedCall): { flag: '--in' | '--at'; value: string } | null {
  if (c.mark !== 'FAKED' || c.argv[0] !== 'trigger' || c.argv[1] !== 'add' || helpAsked(c.argv)) return null;
  for (let k = 2; k < c.argv.length; k++) {
    const m = /^(--in|--at)(?:=(.*))?$/.exec(c.argv[k]!);
    if (m) return { flag: m[1] as '--in' | '--at', value: m[2] ?? c.argv[k + 1] ?? '' };
  }
  return null;
}

/** Where a call first is in the run's order, or Infinity. */
export function firstCall(calls: LoggedCall[], is: (c: LoggedCall) => boolean): number {
  const at = calls.findIndex(is);
  return at < 0 ? Infinity : at;
}
