import type { ReactNode } from "react";
import { X } from "lucide-react";
import { ErrorBoundary } from "./ErrorBoundary";
import { useStatusNoticeStore, type StatusNotice } from "../hooks/useStatusNotice";

const TONE: Record<StatusNotice["tone"], { stripe: string; icon: string }> = {
  yellow: { stripe: "border-l-sol-yellow", icon: "text-sol-yellow" },
  orange: { stripe: "border-l-sol-orange", icon: "text-sol-orange" },
  red: { stripe: "border-l-sol-red", icon: "text-sol-red" },
};

/**
 * Bottom-left home for transient status notices (see useStatusNotice):
 * offline, storage degraded, CLI offline, a machine not delivering, tmux
 * missing. `inRail` is the foot of the open sidebar: the stack takes its own
 * room there and the rail scrolls above it, so no row is ever under a notice.
 * With no sidebar it floats over the viewport corner opposite the sonner
 * toasts, so a status that comes and goes never shifts the page. On a phone
 * the composer and its send button span the bottom of the screen, so there
 * the stack hangs under the top bar instead. Its own look (a tone stripe down
 * the left edge on a flat card) keeps it from reading as one more toast. The
 * floating container ignores the pointer; each card takes it back so its
 * controls work.
 */
export function StatusNoticeStack({ inRail = false }: { inRail?: boolean }) {
  const notices = useStatusNoticeStore((s) => s.notices);
  if (notices.size === 0) return null;
  return (
    <div
      data-status-notices={inRail ? "rail" : "corner"}
      className={inRail
        ? "flex max-h-[50%] shrink-0 flex-col gap-2 overflow-y-auto p-2"
        : "pointer-events-none fixed bottom-4 left-4 z-[60] flex w-[340px] max-w-[calc(100vw-2rem)] flex-col gap-2 max-md:top-[calc(env(safe-area-inset-top)+48px)] max-md:bottom-auto"}
      aria-live="polite"
    >
      {[...notices].map(([id, n]) => (
        <NoticeCard key={id} {...n} />
      ))}
    </div>
  );
}

/** The docked sidebar's frame: the rail, and the notices at its foot while it is open. */
export function SidebarSlot({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col bg-sol-bg-alt" data-cc-sidebar-slot>
      <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      {!hidden && (
        <ErrorBoundary name="StatusNotices" level="inline">
          <StatusNoticeStack inRail />
        </ErrorBoundary>
      )}
    </div>
  );
}

function NoticeCard({ tone, icon: Icon, title, detail, action, onDismiss }: StatusNotice) {
  const t = TONE[tone];
  return (
    <div
      role="status"
      className={`cc-status-notice pointer-events-auto flex shrink-0 items-start gap-2.5 rounded-md border border-sol-border border-l-[3px] bg-sol-card py-2.5 pl-3 pr-2 shadow-xl ${t.stripe}`}
    >
      <Icon className={`mt-0.5 h-4 w-4 flex-shrink-0 ${t.icon}`} />
      <div className="min-w-0 flex-1 text-sm leading-snug text-sol-text">
        <div>{title}</div>
        {detail && <div className="mt-0.5 text-xs text-sol-text-dim">{detail}</div>}
        {action && <div className="mt-1.5">{action}</div>}
      </div>
      {onDismiss && (
        <button
          onClick={onDismiss}
          className="-mt-0.5 p-1 rounded-md text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-alt transition-colors flex-shrink-0"
          aria-label="Dismiss"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
