// React hooks for reading and changing the interface language.
//
// Relative imports only (no `@/`): this module is shared with packages/mobile,
// whose Metro alias points `@/` at mobile's root.
//
// React Compiler safety: `useT()` subscribes to the store's primitive locale
// string and returns a cached translator function whose identity changes only
// when the locale changes. Compiled components therefore invalidate their
// memoized JSX automatically on language switch, with zero per-render cost.

import { useCallback, useMemo } from "react";
import {
  normalizeLocale,
  setActiveLocale,
  translate,
  type AppLocale,
  type TranslateFn,
  type TranslateVars,
} from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";

export function useLocale(): AppLocale {
  return useInboxStore((s) => normalizeLocale(s.clientState?.ui?.locale));
}

export function useT(): TranslateFn {
  const locale = useLocale();
  // Return an inline useCallback so react-compiler-report can read the callback
  // body and prove it depends solely on the reactive `locale` hook value.
  return useCallback((message: string, vars?: TranslateVars) => translate(locale, message, vars), [locale]);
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
  const t = useT();
  const setLocale = useSetLocale();
  return useMemo(() => ({ locale, t, setLocale }), [locale, t, setLocale]);
}
