/**
 * Pure step tokenizer and `eval`-step parser shared between `cast browser do`
 * (`packages/cli/src/stepBatch.ts`, `packages/cli/src/browser/flowStep.ts`)
 * and `validatePeerBrowserArgv` (`packages/shared/contracts/peerBrowser.ts`).
 *
 * Keeping ONE implementation guarantees the security validator splits `do`
 * steps identically to the runner that executes them — no quote/apostrophe
 * parser mismatch can smuggle flags past validation.
 */

/** `[aria-label*='Switch workspace']`: a CSS attribute test with a quoted value. */
const QUOTED_ATTRIBUTE = /\[[\w:-]+\s*[~^$*|]?=\s*(["'])(?:\\.|(?!\1)[^\\])*\1\s*[is]?\s*\]/y;

/**
 * Split a step into arguments, honouring quotes so a typed string may contain
 * spaces: `type #e7 "hello world" --submit`. An apostrophe between two letters
 * or digits (don't, it's) is text, never a quote: steps are typed prose. The
 * quotes inside a CSS attribute test belong to the selector and stay.
 */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  const wordy = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && quote !== '"' && wordy(line[i - 1]) && wordy(line[i + 1])) {
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && line[i + 1] === quote) cur += line[++i];
      else cur += ch;
      continue;
    }
    if (ch === "[") {
      QUOTED_ATTRIBUTE.lastIndex = i;
      const attribute = QUOTED_ATTRIBUTE.exec(line)?.[0];
      if (attribute) {
        cur += attribute;
        i += attribute.length - 1;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur || has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
  }
  if (cur || has) out.push(cur);
  return out;
}

/** The options `eval` takes beside its script, on either side of it. */
const EVAL_FLAG = "--(?:json|no-shot|no-capture|timeout\\s+\\d+)";

export interface EvalStep {
  /** The JavaScript as written, quotes intact, or null when the step names its
   *  script by flag (--file, -b, --stdin) or has none. */
  script: string | null;
  json: boolean;
  timeoutMs?: number;
}

/** An `eval` step read from its raw text, since a script is full of quotes. One
 *  the agent put wholly in one pair of quotes loses that pair, as every other
 *  step does. */
export function parseEvalStep(raw: string): EvalStep {
  let source = ` ${raw.trim().replace(/^eval(?=\s|$)/, "").trim()}`;
  let flags = "";
  const take = (at: RegExp) => {
    source = source.replace(at, (found) => {
      flags += ` ${found}`;
      return "";
    });
  };
  take(new RegExp(`^(?:\\s+${EVAL_FLAG}(?=\\s|$))+`));
  take(new RegExp(`(?:\\s+${EVAL_FLAG})+$`));
  source = source.trim();
  const timeout = /--timeout\s+(\d+)/.exec(flags)?.[1];
  const options = { json: flags.includes("--json"), ...(timeout ? { timeoutMs: Number(timeout) } : {}) };
  if (!source || /^(?:--file|-f|--base64|-b|--stdin)(?=\s|$)/.test(source)) return { script: null, ...options };
  // Avoid `/s` (dotAll) so packages targeting pre-ES2018 (web, sim) compile cleanly.
  const wrapped = /^(["'])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(source);
  return { script: wrapped ? wrapped[2]!.replaceAll(`\\${wrapped[1]}`, wrapped[1]!) : source, ...options };
}
