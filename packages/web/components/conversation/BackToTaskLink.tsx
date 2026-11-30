import Link from "next/link";
import { CornerUpLeft } from "lucide-react";
import { useInboxStore, taskLeftFromSession } from "../../store/inboxStore";

/** The task this conversation's person opened from it and came back from
 *  (ct-103792): one click returns to it. It goes as soon as they visit
 *  anything else, since the task is then no longer the visit before this one. */
function taskReturnPath(s: { recentVisits: any[] }, conversationId: string | null | undefined): string | null {
  return taskLeftFromSession(s.recentVisits, conversationId)?.path ?? null;
}

function taskName(s: { tasks: Record<string, any> }, path: string): string {
  const ref = decodeURIComponent(path.split(/[?#]/)[0].slice("/tasks/".length));
  const task = s.tasks[ref] ?? Object.values(s.tasks).find((t: any) => t?.short_id === ref);
  return task?.title || task?.short_id || ref;
}

export function BackToTaskLink({ conversationId }: { conversationId: string | null | undefined }) {
  const path = useInboxStore((s) => taskReturnPath(s, conversationId));
  const name = useInboxStore((s) => (path ? taskName(s as any, path) : ""));
  if (!path) return null;
  return (
    <Link
      href={path}
      data-cc-back-to-task
      title={`Back to ${name}`}
      className="flex h-7 min-w-0 max-w-[14rem] shrink items-center gap-1 rounded-md px-1.5 text-meta text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text"
    >
      <CornerUpLeft className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="truncate">{name}</span>
    </Link>
  );
}
