import { Check, MessageCircle } from "lucide-react";
import { textSendOutcome, textRecipientLabel, type TextSend } from "../../castCommand";

export function CastTextBlock({ send, output, isError }: { send: TextSend; output: string; isError: boolean }) {
  const { state, reason: refusal } = textSendOutcome(output, isError);
  const failed = state === "refused";
  const pending = state === "sending";
  return (
    <div className="my-2 mx-1 rounded border-l-2 border-sol-green/60 bg-sol-green/5" data-cc-row="text" data-cc-row-tone={failed ? "error" : undefined}>
      <div className="flex items-center gap-2 px-3 pt-2 pb-1 flex-wrap" data-cc-row-head>
        <MessageCircle data-cc-row-icon className="w-3.5 h-3.5 text-sol-green/70 shrink-0" />
        <span data-cc-row-verb className="text-mark font-medium tracking-wide uppercase text-sol-green/70 shrink-0">Text to</span>
        <span className="text-meta font-mono text-sol-text">{textRecipientLabel(send.to)}</span>
        {failed ? (
          <span data-cc-row-meta className="text-sol-red/80 text-meta ml-auto shrink-0">not sent</span>
        ) : pending ? (
          <span data-cc-row-meta className="text-sol-text-dim text-meta ml-auto shrink-0">sending</span>
        ) : (
          <span data-cc-row-meta className="text-sol-green/70 text-meta ml-auto shrink-0 inline-flex items-center gap-0.5"><Check className="w-3 h-3 modern:hidden" />sent · reply comes here</span>
        )}
      </div>
      <div className="px-3 pb-2" data-cc-row-sub>
        {send.kind === "dynamic" ? (
          <code className="text-xs font-mono text-sol-text-secondary break-all">{send.body}</code>
        ) : (
          <div className={`inline-block max-w-[34rem] rounded-2xl rounded-bl-sm px-3 py-1.5 text-sm whitespace-pre-wrap break-words ${failed ? "bg-sol-bg-alt text-sol-text-dim" : "bg-sol-green/15 text-sol-text"}`}>{send.body}</div>
        )}
        {refusal ? <div className="text-meta text-sol-red/80 mt-1.5">{refusal}</div> : null}
      </div>
    </div>
  );
}
