import { useState } from "react";
import { BookOpen, Check, CornerUpRight } from "lucide-react";
import { EntityIdPill } from "../../EntityIdPill";
import { entityRemarkPlugins } from "../../../lib/remarkEntityIds";
import { MESSAGE_MD_REHYPE, MESSAGE_MD_COMPONENTS } from "../../messageMarkdown";
import { extractSendBody } from "../../castCommand";
import { renderAnsi } from "../../../lib/conversationFormat";
import { sendFailureReason, useResendFailedSend } from "../../../lib/failedSend";
import { pressable } from "../../ops/parts";
import { ReactMarkdown } from "../markdown";

// Why a send failed, the whole output on a press, and, when the transcript
// holds the message as it would have gone out, the person's Resend.
function FailedSendLine({ callId, target, body, rawCmd, output, fromConversationId }: { callId: string; target: string; body: string | null; rawCmd: string; output: string; fromConversationId?: string }) {
  const [open, setOpen] = useState(false);
  const reason = sendFailureReason(output);
  return (
    <div data-cc-failed-send className="px-3 pb-2">
      <div className="flex items-center gap-2 text-meta">
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={open ? "Hide output" : "Show output"}
          className="min-w-0 flex-1 truncate text-left text-sol-red/90 hover:underline" data-cc-failed-send-reason>
          {reason || "Not delivered"}
        </button>
        {body !== null && <ResendButton callId={callId} target={target} body={body} output={output} fromConversationId={fromConversationId} />}
      </div>
      {open && (
        <pre data-cc-row-detail className="mt-1 max-h-80 overflow-auto rounded border border-sol-border/30 bg-sol-bg-inset p-2 text-xs font-mono whitespace-pre-wrap break-all text-sol-text-secondary">
          <span className="text-sol-green">$ {rawCmd}</span>{"\n"}{output.trim() ? renderAnsi(output) : "No output"}
        </pre>
      )}
    </div>
  );
}

function ResendButton(props: { callId: string; target: string; body: string; output: string; fromConversationId?: string }) {
  const { send, resent } = useResendFailedSend(props);
  if (!send && !resent) return null;
  return (
    <button type="button" data-cc-resend disabled={resent} onClick={() => send?.()}
      className="shrink-0 rounded border border-sol-border px-2 py-0.5 text-meta text-sol-text hover:bg-sol-bg-alt disabled:cursor-default disabled:text-sol-green/80 disabled:hover:bg-transparent">
      {resent ? "Resent" : "Resend"}
    </button>
  );
}

// Dedicated rendering for the two session-addressed cast commands:
//   cast send <id> "<body>"   → outgoing twin of the incoming SessionMessageBlock
//   cast read <id> <range>    → compact "read" row with a clickable target pill
// Both render the target session as an EntityIdPill (clickable card), so they read
// as conversations between sessions rather than opaque shell invocations.
export function CastSessionRefBlock({ callId, conversationId, cat, target, args, rawCmd, output, isError }: {
  callId: string; conversationId?: string; cat: string; target: string; args: string; rawCmd: string; output: string; isError: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  if (cat === "send") {
    const { body, kind } = extractSendBody(args);
    return (
      <div className="my-2 mx-1 rounded border-l-2 border-sol-blue/60 bg-sol-blue/5" data-cc-row="message" data-cc-row-tone={isError ? "error" : undefined}>
        <div className="flex items-center gap-2 px-3 pt-2 pb-1" data-cc-row-head>
          <CornerUpRight data-cc-row-icon className="w-3.5 h-3.5 text-sol-blue/70 shrink-0" />
          <span data-cc-row-verb className="text-mark font-medium tracking-wide uppercase text-sol-blue/70 shrink-0">Message to</span>
          <EntityIdPill shortId={target} />
          {isError ? (
            <span data-cc-row-meta className="text-sol-red/80 text-meta ml-auto shrink-0">failed</span>
          ) : (
            <span data-cc-row-meta className="text-sol-green/70 text-meta ml-auto shrink-0 inline-flex items-center gap-0.5"><Check className="w-3 h-3" />sent</span>
          )}
        </div>
        {isError && <FailedSendLine callId={callId} target={target} body={kind === "dynamic" ? null : body} rawCmd={rawCmd} output={output} fromConversationId={conversationId} />}
        {kind === "dynamic" ? (
          // The shell computed the real payload ($(…), $VAR, or stdin) before cast
          // ran — the transcript only holds the recipe. Don't dress it up as the
          // delivered message; that misled a sender into resending a 16KB briefing.
          <div className="px-3 pb-2" data-cc-row-sub>
            <code className="text-xs font-mono text-sol-text-secondary break-all">{body}</code>
            <div className="text-meta text-sol-text-dim mt-1">shown as typed — the shell filled in the actual message; open the target session to read what arrived</div>
          </div>
        ) : (
          <div className="px-3 pb-2 text-sm text-sol-text prose prose-invert prose-sm max-w-none" data-cc-row-sub>
            <ReactMarkdown remarkPlugins={entityRemarkPlugins} rehypePlugins={MESSAGE_MD_REHYPE}
              components={MESSAGE_MD_COMPONENTS}
            >{body}</ReactMarkdown>
          </div>
        )}
      </div>
    );
  }

  // cast read <id> <range>
  const range = args.trim();
  return (
    <div className="my-0.5" data-cc-row="cast" data-cc-row-tone={isError ? "error" : undefined}>
      <div
        className="flex items-baseline gap-1.5 text-xs cursor-pointer group flex-wrap"
        {...pressable(() => setExpanded(!expanded))}
        aria-expanded={expanded} data-cc-row-head
      >
        <span data-cc-row-lead className="flex items-center gap-1 font-mono flex-shrink-0 text-sol-violet/80">
          <BookOpen className="w-3 h-3" />
          <span data-cc-row-verb className="group-hover:underline">read</span>
        </span>
        <EntityIdPill shortId={target} />
        {range && <span data-cc-row-object className="text-sol-text-dim font-mono">{range}</span>}
        {isError && <span data-cc-row-meta className="text-sol-red/80 text-meta">(error)</span>}
      </div>
      {expanded && (
        <div data-cc-row-detail className="mt-1 rounded border border-sol-border/30 bg-sol-bg-inset max-h-80 overflow-auto">
          <div className="px-1.5 sm:px-2 py-1 sm:py-1.5 border-b border-sol-border/20 bg-sol-bg-highlight/30">
            <pre className="text-meta sm:text-xs font-mono text-sol-green whitespace-pre-wrap break-all">
              $ {rawCmd}
            </pre>
          </div>
          {output && output.trim() ? (
            <pre className={`p-1.5 sm:p-2 text-meta sm:text-xs font-mono overflow-x-auto whitespace-pre-wrap ${isError ? "text-sol-red" : "text-sol-text-secondary"}`}>
              {renderAnsi(output)}
            </pre>
          ) : (
            <div className="p-2 text-xs text-sol-text-dim">No output</div>
          )}
        </div>
      )}
    </div>
  );
}
