// The locale the interface is shown in: one module-level value shared by web,
// mobile and the shared formatters (../time), so a stamp and the label beside
// it always read in the same language.
//
// React components must not read it at render through getActiveLocale(): the
// React Compiler would cache what was computed from it. They go through a
// hook (web: hooks/useT.tsx) that re-renders them when the locale changes.
// This module is the one part of i18n that carries no catalog, so a CLI or
// server bundle that imports ../time never pulls the translations in.

import { setTimeLocale } from "../time";

export type AppLocale = "en" | "zh-CN";

export const DEFAULT_LOCALE: AppLocale = "en";

export interface LocaleOption {
  readonly id: AppLocale;
  /** The language's name in English, for a reader who cannot read the language itself. */
  readonly label: string;
  /** The language's name in itself: what the picker shows, so a person finds theirs in a UI they cannot read. */
  readonly nativeLabel: string;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { id: "en", label: "English", nativeLabel: "English" },
  { id: "zh-CN", label: "Simplified Chinese", nativeLabel: "简体中文" },
];

export function isSupportedLocale(value: unknown): value is AppLocale {
  return value === "en" || value === "zh-CN";
}

/** The locale a stored or browser locale string stands for; English for anything unsupported. */
export function normalizeLocale(value: unknown): AppLocale {
  if (typeof value !== "string") return DEFAULT_LOCALE;
  const tag = value.trim().toLowerCase().replace(/_/g, "-");
  if (tag === "zh" || tag.startsWith("zh-cn") || tag.startsWith("zh-hans") || tag.startsWith("zh-sg") || tag.startsWith("zh-my")) return "zh-CN";
  return DEFAULT_LOCALE;
}

let activeLocale: AppLocale = DEFAULT_LOCALE;
const listeners = new Set<(locale: AppLocale) => void>();

export function getActiveLocale(): AppLocale {
  return activeLocale;
}

export function setActiveLocale(locale: unknown): void {
  const next = normalizeLocale(locale);
  if (next === activeLocale) return;
  activeLocale = next;
  setTimeLocale(next);
  for (const listener of [...listeners]) listener(next);
}

export function subscribeActiveLocale(listener: (locale: AppLocale) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
