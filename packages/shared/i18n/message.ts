// A small ICU MessageFormat reader for interface copy: `{name}` arguments and
// `{name, plural, one {...} other {...}}` / `{name, select, a {...} b {...}}`
// choices, with `#` standing for a plural's own number inside its branches.
// That is what a translated sentence needs to move a number or a name and
// keep its grammar, and no more: a message formats no date or number of its
// own (the caller does), and there are no ordinals.
//
// An English source string is written in this syntax when it has a variable
// or a plural, and a translation answers in the same syntax.

import { DEFAULT_LOCALE, type AppLocale } from "./activeLocale";

export type MessageVars = Record<string, string | number>;

export type MessageNode =
  | { kind: "text"; value: string }
  | { kind: "arg"; name: string }
  | { kind: "count" }
  | { kind: "plural"; name: string; exact: Map<string, MessageNode[]>; by: Record<string, MessageNode[]>; other: MessageNode[] }
  | { kind: "select"; name: string; by: Record<string, MessageNode[]>; other: MessageNode[] };

export class MessageSyntaxError extends Error {
  constructor(detail: string, readonly source: string, readonly at: number) {
    super(`${detail} at ${at} in: ${source}`);
    this.name = "MessageSyntaxError";
  }
}

const OPEN_QUOTE = new Set(["{", "}", "#"]);

function parseMessage(source: string): MessageNode[] {
  let at = 0;
  const skipSpace = () => {
    while (at < source.length && /\s/.test(source[at])) at++;
  };
  const fail = (detail: string): never => {
    throw new MessageSyntaxError(detail, source, at);
  };
  const readName = () => {
    const start = at;
    while (at < source.length && /[\w.-]/.test(source[at])) at++;
    if (at === start) fail("expected a name");
    return source.slice(start, at);
  };
  const readSelector = () => {
    const start = at;
    if (source[at] === "=") {
      at += 1;
      while (at < source.length && /\d/.test(source[at])) at++;
      if (at === start + 1) fail("expected a number after =");
      return source.slice(start, at);
    }
    return readName();
  };

  // Text up to the end of the message, or to the `}` that closes the argument this text sits in.
  const sequence = (inPlural: boolean, stopsAtBrace: boolean): MessageNode[] => {
    const out: MessageNode[] = [];
    let buffer = "";
    const flush = () => {
      if (buffer) out.push({ kind: "text", value: buffer });
      buffer = "";
    };
    while (at < source.length) {
      const char = source[at];
      if (char === "'") {
        const next = source[at + 1];
        if (next === "'") {
          buffer += "'";
          at += 2;
        } else if (next !== undefined && OPEN_QUOTE.has(next)) {
          // An apostrophe quotes a syntax character. Anywhere else it is an apostrophe ("don't").
          const end = source.indexOf("'", at + 2);
          if (end === -1) fail("unterminated quote");
          buffer += source.slice(at + 1, end);
          at = end + 1;
        } else {
          buffer += "'";
          at += 1;
        }
        continue;
      }
      if (char === "{") {
        flush();
        out.push(argument(inPlural));
        continue;
      }
      if (char === "}") {
        if (stopsAtBrace) break;
        fail("unmatched }");
      }
      if (char === "#" && inPlural) {
        flush();
        out.push({ kind: "count" });
        at += 1;
        continue;
      }
      buffer += char;
      at += 1;
    }
    flush();
    return out;
  };

  const choices = (inPlural: boolean) => {
    const exact = new Map<string, MessageNode[]>();
    const by: Record<string, MessageNode[]> = {};
    let other: MessageNode[] | null = null;
    for (;;) {
      skipSpace();
      if (source[at] === "}") break;
      const selector = readSelector();
      skipSpace();
      if (source[at] !== "{") fail(`expected { after "${selector}"`);
      at += 1;
      const body = sequence(inPlural, true);
      if (source[at] !== "}") fail("expected } to close a choice");
      at += 1;
      if (selector.startsWith("=")) exact.set(selector.slice(1), body);
      else by[selector] = body;
      if (selector === "other") other = body;
    }
    if (!other) throw new MessageSyntaxError("a plural or select needs an other {} choice", source, at);
    return { exact, by, other };
  };

  const argument = (inPlural: boolean): MessageNode => {
    at += 1; // the "{"
    skipSpace();
    const name = readName();
    skipSpace();
    if (source[at] === "}") {
      at += 1;
      return { kind: "arg", name };
    }
    if (source[at] !== ",") fail("expected , or } after a name");
    at += 1;
    skipSpace();
    const type = readName();
    if (type !== "plural" && type !== "select") fail(`unknown argument type "${type}"`);
    skipSpace();
    if (source[at] !== ",") fail("expected , after the argument type");
    at += 1;
    const list = choices(inPlural || type === "plural");
    if (source[at] !== "}") fail("expected } to close the argument");
    at += 1;
    return type === "plural" ? { kind: "plural", name, ...list } : { kind: "select", name, ...list };
  };

  const nodes = sequence(false, false);
  if (at < source.length) fail("unmatched }");
  return nodes;
}

/** The cardinal form a count takes. English has a separate "one"; Chinese has the one form for every number. */
function pluralForm(locale: AppLocale, count: number): string {
  return locale === "en" && count === 1 ? "one" : "other";
}

function print(value: string | number | undefined): string {
  return value === undefined || value === null ? "" : String(value);
}

function render(nodes: readonly MessageNode[], vars: MessageVars, locale: AppLocale, count: number | undefined): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += node.value;
        break;
      case "arg":
        out += print(vars[node.name]);
        break;
      case "count":
        out += print(count);
        break;
      case "plural": {
        const value = Number(vars[node.name]);
        const exact = Number.isFinite(value) ? node.exact.get(String(value)) : undefined;
        out += render(exact ?? node.by[pluralForm(locale, value)] ?? node.other, vars, locale, value);
        break;
      }
      case "select":
        out += render(node.by[String(vars[node.name])] ?? node.other, vars, locale, count);
        break;
    }
  }
  return out;
}

type Compiled = (vars: MessageVars, locale: AppLocale) => string;
const compiled = new Map<string, Compiled>();

/** The message's argument names, each once. */
export function messageArgs(nodes: readonly MessageNode[]): string[] {
  const names = new Set<string>();
  const walk = (list: readonly MessageNode[]) => {
    for (const node of list) {
      if (node.kind === "arg") names.add(node.name);
      else if (node.kind === "plural" || node.kind === "select") {
        names.add(node.name);
        for (const body of [...Object.values(node.by), node.other, ...(node.kind === "plural" ? [...node.exact.values()] : [])]) walk(body);
      }
    }
  };
  walk(nodes);
  return [...names];
}

/** Parse a message, throwing MessageSyntaxError on one that is not well-formed. */
export function parseMessageFor(source: string): MessageNode[] {
  return parseMessage(source);
}

/** `message` with its arguments and choices filled in. A message that does not
 *  parse comes back as written, so a mistyped translation can never blank a
 *  line of the interface; the catalog test refuses one before it ships. */
export function formatMessage(message: string, vars?: MessageVars, locale: AppLocale = DEFAULT_LOCALE): string {
  if (!vars && !message.includes("{") && !message.includes("}") && !message.includes("'")) return message;
  let run = compiled.get(message);
  if (!run) {
    try {
      const nodes = parseMessageFor(message);
      run = (v, l) => render(nodes, v, l, undefined);
    } catch (error) {
      if (!(error instanceof MessageSyntaxError)) throw error;
      run = () => message;
    }
    compiled.set(message, run);
  }
  return run(vars ?? {}, locale);
}
