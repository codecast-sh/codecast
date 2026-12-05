import { VolumeX } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { repairCallAudio, startCallAudio } from "../../lib/calls/callManager";

/** Sound this window is not playing, with the fix on the pill itself: the
 *  browser holding the room's sound (autoplay), or voices that arrive here and
 *  stay silent after a quiet repair (lib/calls/audioHealth). */
export function CallAudioNotice({ roster }: { roster: { user_id: unknown; user_name?: string }[] }) {
  const blocked = useInboxStore((s) => !!s.call.audioBlocked && s.call.phase === "connected");
  const unheardKey = useInboxStore((s) => (s.call.unheard ?? []).join(","));
  if (!blocked && !unheardKey) return null;
  const nameOf = (id: string) =>
    (roster.find((m) => String(m.user_id) === id)?.user_name ?? "someone").split(" ")[0];
  const label = blocked ? "sound off" : `no sound from ${unheardKey.split(",").map(nameOf).join(", ")}`;
  return (
    <button
      type="button"
      onClick={() => void (blocked ? startCallAudio() : repairCallAudio())}
      className="pointer-events-auto absolute left-1/2 top-4 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-sol-orange/50 bg-sol-bg/90 px-2.5 py-1 font-mono text-[12px] text-sol-orange hover:bg-sol-bg"
    >
      <VolumeX className="h-3.5 w-3.5" />
      {label}
      <span className="text-sol-text">· {blocked ? "turn on" : "fix"}</span>
    </button>
  );
}
