// What a deploy target's tile says, here and on the phone (docs/architecture/changes.md CH13).
import type { TargetTile } from "../lib/changes/targetStrip";
import { aboutTime } from "../lib/deploys/forecast";
import { useT } from "./useI18n";

/** What a target is doing, in a few words: what goes out, then what waits behind it. */
export function useTileSays() {
  const t = useT();
  return (x: TargetTile): string => {
    const waits = x.waiting ? t("{count} waiting", { count: x.waiting }) : x.unread === "reading" ? t("reading what waits") : x.unread ? t("can't read what waits") : null;
    const going = x.going === undefined ? null : x.going ? t("{count} going out", { count: x.going }) : t("going out");
    const left = x.eta ? t("{time} left", { time: aboutTime(x.eta.mid) }) : null;
    const first = x.tone === "paused" ? t("paused") : x.tone === "failed" ? t("last deploy failed") : x.tone === "asked" ? t("asked for") : null;
    const moving = [first, going, left, waits].filter(Boolean).join(" · ");
    // One of several speaks for them, by its name, and only when it has something to say.
    return (moving && x.internal ? `${x.name}: ${moving}` : moving) || (x.tone === "unknown" ? t("nothing live known") : x.waiting === null ? t("live") : t("up to date"));
  };
}
