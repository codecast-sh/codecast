// The translator for a page that boots without the store (the share pages): it follows the active locale itself, where
// useT (useI18n.ts) reads it from the store and would pull the whole app into a stranger's page.
import { useSyncExternalStore } from "react";
import { DEFAULT_LOCALE, createTranslator, getActiveLocale, subscribeActiveLocale, type TranslateFn } from "@codecast/shared/i18n";

export const useActiveT = (): TranslateFn => createTranslator(useSyncExternalStore(subscribeActiveLocale, getActiveLocale, () => DEFAULT_LOCALE));
