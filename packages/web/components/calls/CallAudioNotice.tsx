import { MicOff, VolumeX } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { repairCallAudio, repairCallMic, startCallAudio } from "../../lib/calls/callManager";
import { useT } from "../../hooks/useI18n";

/** Sound that is not getting through, with the fix on the pill itself: this
 *  side's own open microphone not leaving the machine after a quiet repair,
 *  the browser holding the room's sound (autoplay), or voices that stay silent
 *  here after a quiet repair (lib/calls/audioHealth). */
export function CallAudioNotice({ roster }: { roster: { user_id: unknown; user_name?: string }[] }) {
  const t = useT();
  const micNotSent = useInboxStore((s) => !!s.call.micNotSent && s.call.phase === "connected" && !s.call.muted);
  const blocked = useInboxStore((s) => !!s.call.audioBlocked && s.call.phase === "connected");
  const unheardKey = useInboxStore((s) => (s.call.unheard ?? []).join(","));
  if (!micNotSent && !blocked && !unheardKey) return null;
  const nameOf = (id: string) =>
    (roster.find((m) => String(m.user_id) === id)?.user_name ?? "someone").split(" ")[0];
  const label = micNotSent
    ? t("your mic isn't reaching anyone")
    : blocked
      ? t("sound off")
      : t("no sound from {names}", { names: unheardKey.split(",").map(nameOf).join(", ") });
  const Icon = micNotSent ? MicOff : VolumeX;
  return (
    <button
      type="button"
      onClick={() => void (micNotSent ? repairCallMic() : blocked ? startCallAudio() : repairCallAudio())}
      className="pointer-events-auto absolute left-1/2 top-4 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-sol-orange/50 bg-sol-bg/90 px-2.5 py-1 font-mono text-[12px] text-sol-orange hover:bg-sol-bg"
    >
      <Icon className="h-3.5 w-3.5" />
      {label}
      <span className="text-sol-text">· {blocked && !micNotSent ? t("turn on") : t("fix")}</span>
    </button>
  );
}
