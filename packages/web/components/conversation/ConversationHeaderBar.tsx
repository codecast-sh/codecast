import type { ReactNode, Ref } from "react";
import { TooltipProvider } from "../ui/tooltip";
import { agentStatusPillSpec } from "./agentStatusPill";
import type { WorkState } from "@codecast/shared/contracts";

export function AgentStatusPill({
  agentStatus,
  disconnected = false,
  live = false,
  placed = null,
}: {
  agentStatus: string | undefined;
  disconnected?: boolean;
  /** The transcript moved recently; stands in for a missing status. */
  live?: boolean;
  /** The work state the inbox places the row in, when it holds the row. */
  placed?: WorkState | null;
}) {
  const spec = agentStatusPillSpec(agentStatus, { disconnected, live, placed });
  if (!spec) return null;
  return (
    <span data-cc-conv-status className={`inline-flex items-center gap-1 px-1 text-meta flex-shrink-0 ${spec.tone}`} title={spec.quiet ? spec.label : undefined}>
      <span className={`w-1.5 h-1.5 rounded-full ${spec.dot}`} />
      {!spec.quiet && <>
        <span className="hidden sm:inline cq-sq3">{spec.label}</span>
        <span className="sm:hidden cq-sq3">{spec.short}</span>
      </>}
    </span>
  );
}

export function ConversationHeaderTitle({
  text,
  lead,
  tooltip,
  onRename,
}: {
  text: ReactNode;
  /** The session's mark, ahead of the title (SessionMark). */
  lead?: ReactNode;
  tooltip?: string;
  /** Present when the viewer may rename the session: click the title to edit it. */
  onRename?: () => void;
}) {
  const title = (
    <h1 data-cc-conv-title className={`cc-panel__title truncate flex-1 min-w-0 ${onRename ? "cursor-text rounded-[4px] hover:bg-sol-bg-alt" : "cursor-default"}`} title={tooltip} onClick={onRename} data-title-rename={onRename ? "" : undefined}>
      {text}
    </h1>
  );
  // The mark sits beside the title in the squeeze row, never around it: the
  // row's rules size the title as its own flex item (globals.css). Wrapped,
  // the wrapper shrank to nothing while the title kept its full width inside
  // it, so the title painted over the facts and the squeeze never saw an
  // overflow to shed for.
  return <>{lead}{title}</>;
}

/**
 * The conversation header's frame, as slots. ConversationView fills every slot
 * from the live session; the marketing hero fills a few with fixture views.
 * The squeeze row sheds chip detail by container width (cq-sq* in
 * globals.css), so the order of the slots is the order they give way in.
 */
export function ConversationHeaderBar({
  headerRef,
  headRef,
  squeezeRowRef,
  className = "",
  lead,
  title,
  titlePills,
  status,
  facts,
  actions,
  end,
  strips,
  children,
}: {
  headerRef?: Ref<HTMLElement>;
  headRef?: Ref<HTMLDivElement>;
  squeezeRowRef?: Ref<HTMLDivElement>;
  className?: string;
  /** Before the title: zen exit, the caller's headerLeft, the identity face. */
  lead?: ReactNode;
  title: ReactNode;
  titlePills?: ReactNode;
  /** Usually an AgentStatusPill. */
  status?: ReactNode;
  /** The dim facts strip: agent and model, branch, task, plan, age. */
  facts?: ReactNode;
  /** The right-hand cluster: live pills, then search, share and the menu. */
  actions?: ReactNode;
  end?: ReactNode;
  /** Full-width strips under the title row, inside the measured block. */
  strips?: ReactNode;
  /** Overlays and docked panes that live inside the header element. */
  children?: ReactNode;
}) {
  return (
    <header ref={headerRef} data-sv-convhead className={`cq-container shrink-0 relative ${className}`}>
      <div>
        <div ref={headRef} className="cc-panel__head gap-2 min-w-0">
          <div ref={squeezeRowRef} className="cq-squeeze-row flex items-center gap-2 min-w-0 overflow-hidden flex-1">
            {lead}
            {title}
            {titlePills}
            {status}
            {facts ? (
              <span data-cc-facts data-cc-conv-meta data-simple-dim className="cq-sq6 flex items-center min-w-0">
                {facts}
              </span>
            ) : null}
            {actions ? (
              <TooltipProvider delayDuration={300}>
                <div data-cc-conv-actions className="flex items-center gap-1 flex-shrink-0 overflow-hidden ml-auto">
                  {actions}
                </div>
              </TooltipProvider>
            ) : null}
          </div>
          {end && <div className="flex-shrink-0">{end}</div>}
        </div>
        {strips}
      </div>
      {children}
    </header>
  );
}
