// Interface languages: which ones exist, how a string is translated, and the
// locale the interface is shown in right now.
//
// - activeLocale.ts: the locale itself. No catalog, so ../time can follow it
//   without a CLI or server bundle carrying the translations.
// - message.ts: the `{name}` / `{name, plural, ...}` message syntax.
// - translate.ts: English source string to translated text.
// - catalogs/zh-CN/: the answers, one file per area of the interface.

export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  getActiveLocale,
  isSupportedLocale,
  normalizeLocale,
  setActiveLocale,
  subscribeActiveLocale,
  type AppLocale,
  type LocaleOption,
} from "./activeLocale";
export { MessageSyntaxError, formatMessage, messageArgs, parseMessageFor, type MessageNode, type MessageVars } from "./message";
export { createTranslator, getCatalog, tActive, translate, type Catalog, type TranslateFn, type TranslateVars } from "./translate";
