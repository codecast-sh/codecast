"use client";
// A change request's page head: who asked, where they asked it, and what they
// asked for, whole. A request is a problem the line works like any other, but
// it has no conversations, severity or trend to count, so the problem's
// numbers give way to the request itself (ProblemSummary).
import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import type { LineSignal } from "../../lib/lineFlow";
import { parseChangeRequest, requestBody, requestSourceName, requestUrl } from "../../lib/line/changeRequest";
import { memberAvatarUrl, memberDisplayName } from "../../lib/liveEntities";
import { teamMembersOf } from "../../lib/activeTeam";
import { useInboxStore } from "../../store/inboxStore";
import { AssigneeFace } from "../identity/AssigneeFace";

type RequestTask = { description?: string; created_at?: number };
type Member = { _id: string; user_id?: string; name?: string; email?: string; image?: string; github_avatar_url?: string; github_username?: string; username?: string; handle?: string };

const OPENED_BY_REQUEST = /^Opened by a request from /;

/** A problem opened by a person's request, and joined by nothing else. Before its findings sync, its description says so. */
export function isChangeRequest(task: RequestTask, signals: LineSignal[]): boolean {
  return signals.length ? signals.every((s) => s.kind === "request") : OPENED_BY_REQUEST.test(task.description ?? "");
}

/** The teammate an email or name points at: the same email, else the address's name as their handle or first name. */
function findMember(members: Member[], askedBy: string): Member | null {
  const who = askedBy.toLowerCase();
  const local = who.split("@")[0];
  return members.find((m) => m.email?.toLowerCase() === who)
    ?? members.find((m) => [m.handle, m.username, m.github_username].some((h) => h?.toLowerCase() === local))
    ?? members.find((m) => m.name?.toLowerCase().split(" ")[0] === local)
    ?? null;
}

const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });

export function RequestHead({ task, signals }: { task: RequestTask; signals: LineSignal[] }) {
  // The oldest request finding is the ask; the task's description carries the same words until it syncs.
  const signal = signals.length ? signals[signals.length - 1] : null;
  const body = signal?.detail_md ?? requestBody(task.description ?? "");
  const req = useMemo(() => parseChangeRequest(body), [body]);
  const url = signal?.evidence_url ?? requestUrl(task.description ?? "");
  const source = signal ? requestSourceName(signal.source) : null;
  const askedAt = signal?.observed_at ?? task.created_at ?? null;

  const members = useInboxStore(teamMembersOf) as Member[];
  const member = useMemo(() => (req.askedBy ? findMember(members, req.askedBy) : null), [members, req.askedBy]);
  const name = member ? memberDisplayName(member) : req.askedBy;

  return (
    <div className="overflow-hidden rounded-lg border border-sol-border/30" data-request-head>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-sol-border/30 bg-sol-bg-alt/40 px-4 py-2.5 text-[13px]">
        {name && <AssigneeFace info={{ name, image: memberAvatarUrl(member) }} size={20} personId={member?.user_id ?? member?._id} />}
        <span className="text-sol-text" data-request-asker>
          {name ? <><span className="font-medium">{name}</span> asked</> : "Asked"}{askedAt ? ` ${day(askedAt)}` : ""}
        </span>
        {req.ref && <span className="font-mono text-meta text-sol-text-dim">{req.ref}</span>}
        {url && (
          <a href={url} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 text-meta text-sol-blue hover:underline" data-request-link>
            {source ? `Open in ${source}` : "Open the request"}<ArrowUpRight className="h-3.5 w-3.5" />
          </a>
        )}
      </div>
      <div className="space-y-3 px-4 py-3 text-[13.5px] leading-relaxed text-sol-text" data-request-text>
        {req.ask && <p className="whitespace-pre-line">{req.ask}</p>}
        {req.sections.map((s) => (
          <div key={s.label}>
            <div className="text-meta font-medium text-sol-text-dim">{s.label}</div>
            <p className="whitespace-pre-line text-sol-text-muted">{s.text}</p>
          </div>
        ))}
        {req.truncated && url && (
          <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-meta text-sol-blue hover:underline" data-request-rest>
            Read the rest{source ? ` in ${source}` : ""}<ArrowUpRight className="h-3 w-3" />
          </a>
        )}
      </div>
    </div>
  );
}
