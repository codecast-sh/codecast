// Special tokens with a bar on either side, for Read aloud's block remover
// (readAloudBlocks.ts): `<|x|>`, `<|x>`, `<x|>`, with the ASCII bar or the
// full-width one, plain or HTML-escaped. Models write their reasoning and tool
// calls between such tokens, and every vendor has its own (gpt-oss, DeepSeek,
// Kimi, Gemma, Cohere, Phi, Llama), so this is ONE rule, not a list per vendor:
//
// - a token whose words include think, thought, thinking, reasoning, tool,
//   function, python or action, or that opens an analysis or commentary channel, or a
//   gpt-oss message addressed to or from a function, opens a machine block;
// - it ends at its own end marker (the same words with begin or start changed
//   to end, or `<|/x|>`, or `<x|>`); a gpt-oss block ends at the first `end`,
//   `call` or `return` token, or at the next `start`; with none the block takes
//   the rest of the message;
// - an end marker with nothing open is a leftover closer: what came before it
//   was inside a block (the caller drops it), the end of a gpt-oss final
//   message aside;
// - a closer right after a quote, a backtick or a backslash sits inside the
//   block's own text, and then it is unclear where the block ends: the rest.
//
// Any other marker is read as the text it is. That is the accepted limit.

/** Stand-ins for an HTML-escaped `<` and `>`: they take part in tags like the real ones and are put back as entities. */
export const LT = "\u0001";
export const GT = "\u0002";

const SOURCE = "[<\\u0001](?:([|｜])([^<>|｜\\n\\u0001\\u0002]{1,60})([|｜])?|([^<>|｜\\n\\u0001\\u0002\\s]{1,60})([|｜]))[>\\u0002]";
const TOKEN = new RegExp(SOURCE, "y");
const TOKEN_ANY = new RegExp(SOURCE, "g");

/** Words of a token that make it a machine's. */
const MACHINE_WORDS = new Set(["think", "thinks", "thinking", "thought", "thoughts", "reasoning", "reason", "tool", "tools", "function", "functions", "python", "analysis", "commentary", "action", "actions"]);
/** Words that only say where a block begins or ends. */
const FRAME_WORDS = new Set(["begin", "start", "end", "of"]);
const CHANNEL = /^\s*(analysis|commentary|thought|final)(?![A-Za-z])/i;
/** A gpt-oss header that names a function: `functions.bash to=assistant`, `assistant to=functions.bash`. */
const FUNCTION_HEADER = /functions?[.=]|=\s*functions?\b/i;

export type Token = {
  /** Where the token starts and the index after it. */
  at: number;
  end: number;
  kind: "open" | "close" | "final" | "other";
  /** The words that pair an opener with its closer. */
  key: string;
  /** An opener ended by the first end, call or return token (gpt-oss), not by a closer of its own words. */
  harmony: boolean;
  /** A closer with no machine words of its own: `<|end|>`, `<|call|>`, `<|im_end|>`. */
  generic: boolean;
  /** One of the bare ends of a gpt-oss message (`<|end|>`, `<|call|>`, `<|return|>`), which close a block that was left open: not an end of turn like `<|im_end|>`. */
  bare: boolean;
};

const OTHER = (at: number, end: number): Token => ({ at, end, kind: "other", key: "", harmony: false, generic: false, bare: false });

/** The token that starts at `at` (a `<`), or null when what is there is not one. */
export function readToken(text: string, at: number): Token | null {
  TOKEN.lastIndex = at;
  const m = TOKEN.exec(text);
  if (!m) return null;
  const end = TOKEN.lastIndex;
  const lead = m[1] ?? "";
  const trail = m[3] ?? m[5] ?? "";
  const body = (m[2] ?? m[4] ?? "").trim();
  const words = body.toLowerCase().replace(/[▁_./:\-\s]+/g, " ").trim().split(" ").filter(Boolean);
  if (!words.length) return OTHER(at, end);
  const has = words.some((w) => MACHINE_WORDS.has(w));
  const first = words[0]!;
  const last = words[words.length - 1]!;
  const key = words.filter((w) => !FRAME_WORDS.has(w)).join(" ");
  const channel = first === "channel" && words.length === 1;
  const after = text.slice(end, end + 40);
  if (lead && trail) {
    const endish = body.startsWith("/") || first === "end" || last === "end" || (words.length === 1 && (first === "call" || first === "return"));
    if (channel) {
      const c = CHANNEL.exec(after)?.[1]?.toLowerCase();
      if (c === "final") return { ...OTHER(at, end), kind: "final" };
      return c ? { ...OTHER(at, end), kind: "open", key: "channel", harmony: true } : OTHER(at, end);
    }
    if (endish) return { ...OTHER(at, end), kind: "close", key, generic: !has, bare: words.length === 1 && (first === "end" || first === "call" || first === "return") };
    if (has) return { ...OTHER(at, end), kind: "open", key };
    // A message from or to a function: `<|start|>functions.bash to=assistant<|message|>` and `<|start|>assistant to=functions.bash<|constrain|>`.
    if (words.length === 1 && (first === "start" || first === "message") && FUNCTION_HEADER.test(text.slice(end, end + 120).split(/<\|?message\|?>/)[0]!)) {
      return { ...OTHER(at, end), kind: "open", key: "message", harmony: true };
    }
    return OTHER(at, end);
  }
  if (lead) {
    // `<|channel>thought` (Gemma), `<|tool_call>`, `<|tool_response>`.
    if (channel && /^\s*(?:analysis|commentary|thought)(?![A-Za-z])/i.test(after)) return { ...OTHER(at, end), kind: "open", key: "channel" };
    return has ? { ...OTHER(at, end), kind: "open", key } : OTHER(at, end);
  }
  // `<channel|>`, `<tool_call|>`: the closer of a token with a bar only in front.
  return has || channel ? { ...OTHER(at, end), kind: "close", key } : OTHER(at, end);
}

/**
 * Where the block opened by `open` ends: the index after its closer (before
 * the next `start` token for a gpt-oss block, which is the next message), or
 * -1 when none ends it or it is unclear where (a closer after a quote).
 */
export function tokenBlockEnd(text: string, open: Token): number {
  TOKEN_ANY.lastIndex = open.end;
  let depth = 1;
  for (let m = TOKEN_ANY.exec(text); m; m = TOKEN_ANY.exec(text)) {
    const t = readToken(text, m.index);
    if (!t) continue;
    // The next scan goes on after this token, and a whole token is never searched twice.
    TOKEN_ANY.lastIndex = t.end;
    if (open.harmony) {
      if (t.kind === "close" && t.generic) return /["'`\\]/.test(text[t.at - 1] ?? "") ? -1 : t.end;
      // Another message begins: this one is over, and the new one is read on its own.
      if (t.kind === "other" && /^[<\u0001][|｜]\s*start\s*[|｜][>\u0002]$/i.test(text.slice(t.at, t.end))) return t.at;
      continue;
    }
    if (t.key !== open.key) continue;
    if (t.kind === "open") depth++;
    else if (t.kind === "close") {
      if (/["'`\\]/.test(text[t.at - 1] ?? "")) return -1;
      if (--depth === 0) return t.end;
    }
  }
  return -1;
}
