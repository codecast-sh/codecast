import { ChevronLeft } from "lucide-react";
import { useRouter } from "next/navigation";
import { useT } from "../../hooks/useI18n";
import { currentChatReturn } from "../../lib/chatReturn";

/** One press back to the page a chat pop-up interrupted (lib/chatReturn). */
export function ChatReturnButton({ channelId }: { channelId: string }) {
  const t = useT();
  const router = useRouter();
  const back = currentChatReturn(channelId);
  if (!back) return null;
  return (
    <button type="button" className="ch-return" onClick={() => router.push(back.path)} title={t("Back to {name}", { name: back.name })}>
      <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
      <span className="ch-return-name">{back.name}</span>
    </button>
  );
}
