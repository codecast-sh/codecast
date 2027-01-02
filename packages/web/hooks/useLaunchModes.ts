// What each launch mode of the new-session composer (Ephemeral, Isolated, Ship it, New project) is called and the facts its
// hover shows. The facts are rows, a name and a value, so a glance answers what the mode does.
import { FolderPlus, Rocket, Timer, Unlink, type LucideIcon } from "lucide-react";
import { limitLabel, shortSpanLabel } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "./useI18n";
import { useNoMemoryWords } from "./useNoMemory";

export type LaunchFact = { name: string; value: string };
export type LaunchModeInfo = { Icon: LucideIcon; label: string; tone: string; track: string; hint: string; facts: LaunchFact[] };

/** The person's own idle limit as a phrase ("1 hour"), or null before it has loaded. */
export function useIdleLimitWords(): string | null {
  const t = useT();
  const idleMs = useInboxStore((s) => s.temporarySettings?.idle_ms) as number | undefined;
  return typeof idleMs === "number" && idleMs > 0 ? limitLabel(t, idleMs) : null;
}

/** The same limit short enough for a button ("1 hr"). */
export function useIdleLimitShort(): string | null {
  const t = useT();
  const idleMs = useInboxStore((s) => s.temporarySettings?.idle_ms) as number | undefined;
  return typeof idleMs === "number" && idleMs > 0 ? shortSpanLabel(t, idleMs) : null;
}

export function useEphemeralInfo(): LaunchModeInfo {
  const t = useT();
  const limit = useIdleLimitWords();
  return {
    Icon: Timer, label: t("Ephemeral"), tone: "text-sol-cyan", track: "bg-sol-cyan/30", hint: t("deletes itself"),
    facts: [
      { name: limit ? t("Idle {limit}", { limit }) : t("Once idle"), value: t("hidden from your lists") },
      { name: t("A day later"), value: t("deleted") },
      { name: t("Until then"), value: t("Keep makes it ordinary") },
      { name: t("Seen by"), value: t("only you") },
    ],
  };
}

export function useIsolatedInfo(agentType: string | null | undefined): LaunchModeInfo {
  const t = useT();
  const { notesOff } = useNoMemoryWords(agentType);
  return {
    Icon: Unlink, label: t("Isolated"), tone: "text-sol-violet", track: "bg-sol-violet/30", hint: t("both ways"),
    facts: [
      { name: t("Reads"), value: t("no other session") },
      { name: t("Read by"), value: t("no later session") },
      { name: t("Agent notes"), value: notesOff ? t("off") : t("not turned off") },
      { name: t("Old files"), value: t("still readable, not a sandbox") },
      { name: t("Set"), value: t("at the start, for good") },
    ],
  };
}

export function useShipInfo(): LaunchModeInfo {
  const t = useT();
  return {
    Icon: Rocket, label: t("Ship it"), tone: "text-sol-violet", track: "bg-sol-violet/30", hint: t("to production"),
    facts: [
      { name: t("Does"), value: t("makes the change, ships it") },
      { name: t("Inbox"), value: t("only if it needs you") },
    ],
  };
}

export function useNewProjectInfo(): LaunchModeInfo {
  const t = useT();
  return {
    Icon: FolderPlus, label: t("New project"), tone: "text-sol-cyan", track: "bg-sol-cyan/30", hint: t("main session"),
    facts: [
      { name: t("Creates"), value: t("a project") },
      { name: t("This session"), value: t("is its main one") },
    ],
  };
}
