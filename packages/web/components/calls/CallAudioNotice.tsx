import { MicOff, VolumeX } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { repairCallAudio, repairCallMic, startCallAudio } from "../../lib/calls/callManager";
import { useT } from "../../hooks/useI18n";

const PILL =
  "pointer-events-auto absolute left-1/2 top-4 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-sol-orange/50 bg-sol-bg/90 px-2.5 py-1 font-mono text-[12px] text-sol-orange";

/** Sound that is not getting through. Where this window can fix it, the fix
 *  is the pill itself: this side's own open microphone not leaving the
 *  machine, the browser holding the room's sound (autoplay), or voices whose
 *  packets arrive and stay silent here (lib/calls/audioHealth). A voice whose
 *  packets stopped coming is the speaker's to fix, so it is only named. */
export function CallAudioNotice({ roster }: { roster: { user_id: unknown; user_name?: string }[] }) {
  const t = useT();
  const micNotSent = useInboxStore((s) => !!s.call.micNotSent && s.call.phase === "connected" && !s.call.muted);
  const blocked = useInboxStore((s) => !!s.call.audioBlocked && s.call.phase === "connected");
  const unheardKey = useInboxStore((s) => (s.call.unheard ?? []).join(","));
  const notArrivingKey = useInboxStore((s) => (s.call.notArriving ?? []).join(","));
  const nameOf = (id: string) =>
    (roster.find((m) => String(m.user_id) === id)?.user_name ?? "someone").split(" ")[0];
  const names = (key: string) => key.split(",").map(nameOf).join(", ");
  if (micNotSent || blocked || unheardKey) {
    const label = micNotSent
      ? t("your mic isn't reaching anyone")
      : blocked
        ? t("sound off")
        : t("no sound from {names}", { names: names(unheardKey) });
    const Icon = micNotSent ? MicOff : VolumeX;
    return (
      <button
        type="button"
        onClick={() => void (micNotSent ? repairCallMic() : blocked ? startCallAudio() : repairCallAudio())}
        className={`${PILL} hover:bg-sol-bg`}
      >
        <Icon className="h-3.5 w-3.5" />
        {label}
        <span className="text-sol-text">· {blocked && !micNotSent ? t("turn on") : t("fix")}</span>
      </button>
    );
  }
  if (!notArrivingKey) return null;
  return (
    <div role="status" className={PILL}>
      <MicOff className="h-3.5 w-3.5" />
      {t("{names}'s mic isn't reaching the call", { names: names(notArrivingKey) })}
    </div>
  );
}
