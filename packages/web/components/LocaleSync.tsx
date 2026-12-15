// Mirrors the store's interface locale to @codecast/shared/i18n's active locale
// (for non-React formatters like @codecast/shared/time) and to <html lang>.

import { setActiveLocale } from "@codecast/shared/i18n";
import { useLocale } from "../hooks/useI18n";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useInboxStore } from "../store/inboxStore";

// Seed active locale synchronously from criticalUiPrefs before the first render.
setActiveLocale(useInboxStore.getState().clientState?.ui?.locale);

export function LocaleSync() {
  const locale = useLocale();
  useWatchEffect(() => {
    setActiveLocale(locale);
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);
  return null;
}
