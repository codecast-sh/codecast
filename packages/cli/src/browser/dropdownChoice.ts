// What an answer says about a sensitive dropdown (an expiry month) without
// saying what is chosen. The options are page text and stay; the choice goes
// wherever it stands apart from them. Each string is judged by what holds it:
// a list of the options stays whole, since one missing name would tell the
// choice, while the value beside that list is hidden.

import { HIDDEN_VALUE, isJson, matcher, unquote, type DropdownChoice, type FieldValues } from "./redaction.js";
import { sensitiveName } from "./sensitiveField.js";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Do these strings hold at least half of the options that are not chosen? */
function lists(said: ReadonlySet<string>, options: readonly string[], c: DropdownChoice): boolean {
  const others = options.filter((o) => o && !c.chosen.includes(o));
  return others.length > 0 && others.filter((o) => said.has(squash(o))).length * 2 >= others.length;
}

/** What may stand in a list of this dropdown's options: their names, their values, or both. Null when it is no such list. */
function listed(said: ReadonlySet<string>, c: DropdownChoice): string[] | null {
  const names = lists(said, c.options, c);
  const values = lists(said, c.values, c);
  return names || values ? [...(names ? c.options : []), ...(values ? c.values : [])].map(squash) : null;
}

/** A field's name, what sets its value apart, and the value: `exp_month: 11`, `exp_month=11`, `exp: 11/2033`. */
function namedValue(choices: readonly DropdownChoice[]): RegExp {
  const v = [...new Set(choices.flatMap((c) => c.chosen))].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
  return new RegExp(String.raw`(?<![\w])([A-Za-z_][^\n:=|,;\t"'{}]{0,60}?)(["'\]]*(?:\s*(?:=>|->|→|[:=|,\t])\s*|[ ]+)["'\[]*)((?:${v})(?:\s*[/-]\s*(?:${v}))*)(?![\w])`, "g");
}

function hideInText(text: string, choices: readonly DropdownChoice[]): string {
  const is = matcher(choices.flatMap((c) => c.chosen));
  if (is(text) || (/^\s*".*"\s*$/.test(text) && is(unquote(text.trim())))) return HIDDEN_VALUE;
  const own = new Set(choices.flatMap((c) => c.names));
  const out = text.replace(namedValue(choices), (all, name: string, mark: string, value: string, at: number) => {
    const last = /[^\s]+$/.exec(name)?.[0] ?? "";
    const sign = mark.replace(/["'\[\]\s]/g, "");
    // A bare space or a comma is also how prose runs on, so only the field's own name, when it is no plain word, counts before one.
    const names = /^(?:[:=]|=>|->|→)$/.test(sign) ? own.has(last) || sensitiveName(name) : own.has(last) && (!!sign || !/^[a-z]+$/i.test(last));
    if (!names) return all;
    const rest = text.slice(at + all.length).replace(/^[\s,;|"'\[\]]+/, "");
    const starts = choices.some((c) => [c.options, c.values].some((o) => {
      const next = o[o.indexOf(value) + 1];
      return o.includes(value) && !!next && rest.startsWith(next);
    }));
    return starts ? all : name + mark + HIDDEN_VALUE;
  });
  // Values joined by a comma or a line each: the choice is one of the pieces, unless the pieces are the options.
  const pieces = out.split(/(\r?\n|[,;|\t])/);
  if (pieces.length < 2) return out;
  const said = new Set(pieces.map(squash));
  const flat = squash(out);
  const apart = choices.filter((c) => {
    const others = c.options.filter((o) => o && !c.chosen.includes(o));
    return !listed(said, c) && !(others.length && others.filter((o) => flat.includes(squash(o))).length * 2 >= others.length);
  });
  const alone = matcher(apart.flatMap((c) => c.chosen));
  return pieces.map((p) => (alone(p) ? p.replace(/\S(?:.*\S)?/, HIDDEN_VALUE) : p)).join("");
}

/** The strings a container holds itself, or in the records right under it: `["January", …]`, `[{ text: "January", value: "01" }, …]`. */
function stringsOf(v: object): Set<string> {
  const direct = Object.values(v);
  const under = Array.isArray(v) ? direct.flatMap((x) => (x && typeof x === "object" ? Object.values(x) : [])) : [];
  return new Set([...direct, ...under, ...(Array.isArray(v) ? [] : Object.keys(v))].filter((x): x is string => typeof x === "string").map(squash));
}

function hideInJson(json: string, choices: readonly DropdownChoice[]): string {
  const is = matcher(choices.flatMap((c) => c.chosen));
  const own = new Set(choices.flatMap((c) => c.names));
  let changed = false;
  const hidden = () => ((changed = true), HIDDEN_VALUE);
  const walk = (v: unknown, key: string, keep: ReadonlySet<string>, list: boolean): unknown => {
    const named = own.has(key) || sensitiveName(key);
    if (typeof v === "string") {
      if (!named && keep.has(squash(v))) return v;
      const said = hideInText(v, choices);
      return said === v ? v : ((changed = true), said);
    }
    if (typeof v === "number") return key === "selectedIndex" || ((named || key === "value") && is(String(v))) ? hidden() : v;
    // Which option of a list is the chosen one.
    if (typeof v === "boolean") return list && !/disabled|hidden/i.test(key) ? hidden() : v;
    if (!v || typeof v !== "object") return v;
    const said = stringsOf(v);
    const options = choices.flatMap((c) => listed(said, c) ?? []);
    const stay = new Set([...options, ...(list ? keep : [])]);
    // A record in a list of options is part of it; anything deeper is judged by itself.
    const child = (x: unknown, k: string) => (x && typeof x === "object" ? walk(x, k, stay, Array.isArray(v) && options.length > 0) : walk(x, k, stay, list || options.length > 0));
    if (Array.isArray(v)) return v.map((x) => child(x, ""));
    // A ref's `name` is what an element is called, an option's included.
    const ref = typeof (v as { role?: unknown }).role === "string";
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ref && k === "name" ? x : child(x, k)]));
  };
  const out = walk(JSON.parse(json), "", new Set(), false);
  if (!changed) return json;
  const indent = /^\s*[{[]\r?\n([ \t]+)/.exec(json)?.[1];
  return JSON.stringify(out, null, indent) + /\s*$/.exec(json)![0];
}

/** An answer without what any sensitive dropdown of the page is set to. */
export function hideChoice(text: string, f: FieldValues): string {
  const choices = f.choices.filter((c) => c.chosen.length);
  if (!choices.length) return text;
  return isJson(text) ? hideInJson(text, choices) : hideInText(text, choices);
}
