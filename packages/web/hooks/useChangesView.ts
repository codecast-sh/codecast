// How the changes page draws its changes (docs/architecture/changes.md CH13): down a list or along the track, and the
// deploy target picked. Both ride the address. The view is the reader's own and remembered; a picked target is not.
import { useCallback } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { rememberFilters, useRememberedFilters } from "../lib/rememberedFilters";

export type ChangesView = "list" | "track";
const PAGE = "changes-view";
const KEYS = ["view"] as const;

export function useChangesView(): { view: ChangesView; target: string | null; setView: (view: ChangesView) => void; setTarget: (key: string | null) => void } {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const address = params?.toString() ?? "";
  const opened = useRememberedFilters(PAGE, KEYS, params);
  const put = useCallback((key: string, value: string | null) => {
    const next = new URLSearchParams(address);
    value === null ? next.delete(key) : next.set(key, value);
    const qs = next.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
  }, [address, pathname, router]);
  const setView = useCallback((view: ChangesView) => {
    const value = view === "track" ? view : null;
    rememberFilters(PAGE, { view: value });
    put("view", value);
  }, [put]);
  const setTarget = useCallback((key: string | null) => put("target", key), [put]);
  return { view: opened.get("view") === "track" ? "track" : "list", target: params?.get("target") ?? null, setView, setTarget };
}
