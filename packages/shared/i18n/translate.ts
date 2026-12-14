// Translating an English source string. The string itself is the key: a
// component writes t("Save changes") where it used to write the words, a
// catalog answers "保存更改", and a string no catalog knows comes back as
// written. So copy added upstream is only ever untranslated, never missing or
// blank, and a test that looks for English words keeps finding them.

import { DEFAULT_LOCALE, getActiveLocale, type AppLocale } from "./activeLocale";
import { formatMessage, type MessageVars } from "./message";
import { zhCNCatalog } from "./catalogs/zh-CN";

export type TranslateVars = MessageVars;

/** One language's answers: an English source string to its text in that language. */
export type Catalog = Readonly<Record<string, string>>;

export type TranslateFn = (message: string, vars?: TranslateVars) => string;

const CATALOGS: Record<AppLocale, Catalog> = {
  en: {},
  "zh-CN": zhCNCatalog,
};

/** `message` in `locale`: the catalog's answer when it has one, else the message itself. Arguments are filled in either way. */
export function translate(locale: AppLocale, message: string, vars?: TranslateVars): string {
  const catalog = CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
  const hasAnswer = Object.prototype.hasOwnProperty.call(catalog, message);
  const text = hasAnswer ? catalog[message] : message;
  // An untranslated fallback is still English, so its plural branches use English rules.
  return formatMessage(text, vars, hasAnswer ? locale : DEFAULT_LOCALE);
}

const translators = new Map<AppLocale, TranslateFn>();

/** The translator for `locale`: the same function on every call, so a component that depends on it re-renders only when the locale changes. */
export function createTranslator(locale: AppLocale): TranslateFn {
  let t = translators.get(locale);
  if (!t) translators.set(locale, (t = (message, vars) => translate(locale, message, vars)));
  return t;
}

/** `message` in the active locale, for code that runs outside a render: an event handler, a toast, a shared formatter. */
export function tActive(message: string, vars?: TranslateVars): string {
  return translate(getActiveLocale(), message, vars);
}

/** The raw answers of `locale`, for the coverage report and the catalog test. */
export function getCatalog(locale: AppLocale): Catalog {
  return CATALOGS[locale] ?? CATALOGS[DEFAULT_LOCALE];
}
