import type { TeamShareMode } from "./teamFeedRows";

/** `icon` is a 24px stroke path. `tone` is the option's own text colour, for a
 *  surface that marks the pick without the filled `selected` pill. */
export type SegmentedOption<T extends string> = { value: T; label: string; selected: string; icon: string; tone?: string };

const TEAL = "text-teal-600 dark:text-teal-300";
const EMERALD = "text-emerald-600 dark:text-emerald-300";

/** The per-session team sharing choices, least shared first. */
export const TEAM_SHARE_MODES: SegmentedOption<TeamShareMode>[] = [
  {
    value: "private",
    label: "Hidden",
    selected: "bg-sol-bg text-sol-text",
    tone: "text-sol-text",
    icon: "M3.98 8.223A10.477 10.477 0 001.934 12C3.226 16.338 7.244 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.45 10.45 0 0112 4.5c4.756 0 8.773 3.162 10.065 7.498a10.523 10.523 0 01-4.293 5.774M6.228 6.228L3 3m3.228 3.228l3.65 3.65m7.894 7.894L21 21m-3.228-3.228l-3.65-3.65m0 0a3 3 0 10-4.243-4.243m4.242 4.242L9.88 9.88",
  },
  {
    value: "summary",
    label: "Summary",
    selected: `bg-teal-500/20 ${TEAL}`,
    tone: TEAL,
    icon: "M8.25 6.75h12M8.25 12h12m-12 5.25h12M3.75 6.75h.007v.008H3.75V6.75zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zM3.75 12h.007v.008H3.75V12zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0zm-.375 5.25h.007v.008H3.75v-.008zm.375 0a.375.375 0 11-.75 0 .375.375 0 01.75 0z",
  },
  {
    value: "full",
    label: "Full",
    selected: `bg-emerald-500/20 ${EMERALD}`,
    tone: EMERALD,
    icon: "M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z M15 12a3 3 0 11-6 0 3 3 0 016 0z",
  },
];
