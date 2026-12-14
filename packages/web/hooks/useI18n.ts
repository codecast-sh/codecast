// React hooks for reading and changing the interface language.
//
// Relative imports only (no `@/`): this module is shared with packages/mobile,
// whose Metro alias points `@/` at mobile's root.
//
// React Compiler safety: `useT()` subscribes to the store's primitive locale
// string and returns a cached translator function whose identity changes only
// when the locale changes. Compiled components therefore invalidate their
// memoized JSX automatically on language switch, with zero per-render cost.

import { useCallback } from "react";
import {
  createTranslator,
  normalizeLocale,
  setActiveLocale,
  type AppLocale,
  type TranslateFn,
} from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";

export function useLocale(): AppLocale {
  return useInboxStore((s) => normalizeLocale(s.clientState?.ui?.locale));
}

export function useT(): TranslateFn {
  return createTranslator(useLocale());
}

export function useSetLocale(): (locale: AppLocale) => void {
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  return useCallback((locale: AppLocale) => {
    const next = normalizeLocale(locale);
    setActiveLocale(next);
    updateClientUI({ locale: next });
  }, [updateClientUI]);
}

export function useI18n() {
  const locale = useLocale();
  const t = createTranslator(locale);
  const setLocale = useSetLocale();
  return { locale, t, setLocale };
}
