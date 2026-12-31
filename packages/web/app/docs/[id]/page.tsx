"use client";
import { useCallback, useMemo, useState } from "react";
import { ShortId } from "../../../components/ShortId";
import { useParams, useRouter } from "next/navigation";
import { useInboxStore, DocDetail, type DocItem } from "../../../store/inboxStore";
import { useWorkspaceCollection } from "../../../hooks/useWorkspaceCollection";
import { useSyncDocDetail } from "../../../hooks/useSyncDocs";
import { usePlanDocReview } from "../../../hooks/useSyncPlanReview";
import { usePlanChanges } from "../../../hooks/usePlanChanges";
import { PlanReviewBar } from "../../../components/PlanReviewBar";
import { planUnderRevision } from "../../../lib/planReview";
import { useOpenLinkedSession } from "../../../hooks/useOpenLinkedSession";
import { DetailSplitLayout } from "../../../components/DetailSplitLayout";
import { AuthGuard } from "../../../components/AuthGuard";
import { AppLoader } from "../../../components/AppLoader";
import { DocListContent } from "../page";
import { RETYPABLE_DOC_TYPES, DOC_TYPE_LABELS, docTypeLabel, stripTitleHeading, leadingHeading } from "@codecast/shared/docs";
import { docTypeStyle } from "../../../lib/docTypeStyle";
import { DocumentDetailLayout } from "../../../components/DocumentDetailLayout";
import { LiveArtifactPage } from "../../../components/live/LiveArtifactPage";
import { isArtifactDocType } from "@codecast/shared/artifacts";
import { EntryTimeline, type TimelineEntry } from "../../../components/EntryTimeline";
import { ShareControl } from "../../../components/ShareControl";
import { policyTeamOf } from "@codecast/shared/contracts";
import { ErrorBoundary } from "../../../components/ErrorBoundary";
import { FeedCard } from "../../../components/ActivityFeed";
import { WatchButton } from "../../../components/WatchButton";
import { Badge } from "../../../components/ui/badge";
import "../../../components/editor/editor.css";
import {
  Star,
  Archive,
  CircleDot,
  Tag,
} from "lucide-react";
import { taskPriority } from "../../../lib/taskPriority";
import { statusVisual, taskStatusOf, useTeamTaskStatusList } from "../../../lib/taskStatuses";
import Link from "next/link";
import { toast } from "sonner";
import { DocDates } from "../../../components/DocDates";

import { windowOrgTree } from "../../../store/orgSlice";
import { ClosedRoleDoc } from "../../../components/org/scope/ScopeTabs";
import { useT } from "../../../hooks/useI18n";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { modernPill, modernToneOf } from "../../../components/ui/modernLook";

// The docs page draws the title apart from the blocks, so the Changes view takes it off the text and compares it by itself.
const PLAN_READING = { prepare: stripTitleHeading, titleOf: leadingHeading };

function DocTypeSelector({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const type = docTypeStyle(value);

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className={`text-xs px-2 py-0.5 rounded-md border transition-colors cursor-pointer ${type.color} ${type.bg} hover:opacity-80`}
      >
        {docTypeLabel(value)}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full left-0 mt-1 bg-sol-bg border border-sol-border/50 rounded-lg shadow-xl py-1 z-50 min-w-[130px]">
            {RETYPABLE_DOC_TYPES.map((key) => (
              <button
                key={key}
                onClick={() => {
                  onChange(key);
                  setOpen(false);
                }}
                className={`w-full text-left px-3 py-1.5 text-xs transition-colors ${
                  key === value
                    ? "bg-sol-bg-highlight text-sol-text"
                    : "text-sol-text-muted hover:bg-sol-bg-alt"
                }`}
              >
                <span className={docTypeStyle(key).color}>{DOC_TYPE_LABELS[key]}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

export default function DocDetailPage() {
  return (
    <AuthGuard>
      <DetailSplitLayout list={<DocListContent />} closeHref="/docs">
        <ErrorBoundary name="DocDetail" level="panel">
          <DocDetailContent />
        </ErrorBoundary>
      </DetailSplitLayout>
    </AuthGuard>
  );
}

function DocDetailContent() {
  const params = useParams();
  const router = useRouter();
  const openLinkedSession = useOpenLinkedSession();
  const id = params.id as string;

  const t = useT();
  const detailResult = useSyncDocDetail(id);

  const detail = useInboxStore((s) => s.docDetails[id]) as DocDetail | undefined;
  const listItem = useInboxStore((s) => s.docs[id]) as DocDetail | undefined;
  // Backlinks and child pages are LISTS, so they read through the sanctioned
  // workspace reader — the store caches docs from every workspace viewed.
  const allDocs = useWorkspaceCollection<DocItem>("docs");
  // null is the server's answer that there is no doc here this person can
  // open, whatever a cache still holds.
  const notADoc = detailResult === null;
  const data = notADoc ? undefined : detail || listItem;
  // A plan document an agent waits on is read only and draws the round, as the plan page does (one rule: lib/planReview).
  const planOfDoc = (data as any)?.plan_id ? String((data as any).plan_id) : undefined;
  const planReview = usePlanDocReview(planOfDoc, planOfDoc ? String(data!._id) : undefined);
  const underRevision = planUnderRevision(planReview.review?.standing);
  // The text the page draws: the round's while somebody revises the plan, else the document's.
  const shownText = underRevision ? (planReview.roundText ?? detail?.content ?? "") : (listItem?.content || (data as any)?.content || "");
  const changes = usePlanChanges(planOfDoc, planReview.review, shownText, PLAN_READING);

  // The id may be a conversation's (malformed /docs/<conversationId> link).
  // When the server says "not a doc" and the id is a session we know, land in
  // the conversation instead of a dead-end. Mirrors /tasks/[id].
  // A role's brief or charter says which it is instead of "not found".
  const closedAs = useInboxStore((s) => {
    if (!notADoc) return null;
    const roles = windowOrgTree(s)?.roles ?? [];
    return roles.some((r) => r.brief_doc_id === id) ? "brief" : roles.some((r) => r.charter_doc_id === id) ? "charter" : null;
  });
  const sessionForBadId = useInboxStore((s) => (notADoc ? s.sessions[id] : undefined));
  useWatchEffect(() => {
    if (notADoc && sessionForBadId) router.replace(`/conversation/${id}`);
  }, [notADoc, sessionForBadId, id, router]);

  // Compute backlinks: docs that link to this doc via linked_doc_ids
  const backlinks = useMemo(() => {
    return allDocs.filter(
      (d) => d._id !== id && d.linked_doc_ids?.includes(id)
    );
  }, [allDocs, id]);
  // Child docs (pages nested under this doc)
  const childDocs = useMemo(() => {
    return allDocs
      .filter((d) => d.parent_id === id)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  }, [allDocs, id]);
  // Related tasks render in their team's own status vocabulary.
  const taskStatuses = useTeamTaskStatusList((data as any)?.team_id ?? null);
  const updateDoc = useInboxStore((s) => s.updateDoc);
  const pinDoc = useInboxStore((s) => s.pinDoc);
  const promoteToPlan = useInboxStore((s) => s.promoteDocToPlan);

  const handlePin = useCallback(async () => {
    if (!data) return;
    await pinDoc(data._id, !data.pinned);
  }, [data, pinDoc]);

  const handleArchive = useCallback(() => {
    if (!data) return;
    useInboxStore.getState().archiveDoc(data._id);
    router.push("/docs");
  }, [data, router]);

  const handleTypeChange = useCallback(
    async (newType: string) => {
      if (!data) return;
      if (newType === "plan" && !(data as any).plan_id) {
        const result = await promoteToPlan(data._id);
        if (result?.short_id) {
          toast.success("Promoted to plan");
          router.push(`/plans/${result.short_id}`);
          return;
        }
      }
      updateDoc(data._id, { doc_type: newType });
    },
    [data, updateDoc, promoteToPlan, router]
  );

  if (!data) {
    // The query resolved to null and nothing is cached for this id → it doesn't
    // address an accessible doc (e.g. a conversation id from a malformed
    // /docs/<id> link). Show a graceful empty state rather than spinning forever.
    if (notADoc) {
      // Redirecting to the conversation (effect above) — show the loader.
      if (sessionForBadId) return <AppLoader className="min-h-[16rem] h-full" />;
      return (
        <div className="flex flex-col items-center justify-center h-full gap-2 text-sol-text-dim text-sm">
          {closedAs ? <ClosedRoleDoc kind={closedAs} /> : <span>{t("This document doesn't exist, or you can't open it")}</span>}
          <Link href="/docs" className="text-sol-blue hover:underline text-xs">
            Back to docs
          </Link>
        </div>
      );
    }
    return <AppLoader className="min-h-[16rem] h-full" />;
  }

  const doc = data;
  // Boards, sheets and dashboards hold elements, not markdown: their own shell.
  if (isArtifactDocType(doc.doc_type)) return <LiveArtifactPage doc={doc as any} />;
  const conversation = data.conversation;
  const relatedTasks = data.related_tasks || [];
  // Unified comment/entry timeline agents append via the CLI. Rides on the
  // detail query (webGetDocDetail spreads the whole row); the list query
  // strips it, so it appears once the detail syncs.
  const docEntries = (doc as any).entries as TimelineEntry[] | undefined;

  const hasRelatedContent =
    (docEntries?.length ?? 0) > 0 ||
    (doc as any).active_plan ||
    childDocs.length > 0 ||
    backlinks.length > 0 ||
    ((doc as any).related_conversations?.length > 0 || conversation) ||
    relatedTasks.length > 0;

  return (
    <div className="h-full min-w-0">
        <DocumentDetailLayout
          docId={doc._id}
          title={(doc as any).display_title ?? doc.title}
          markdownContent={underRevision ? (planReview.roundText ?? detail?.content ?? "") : (listItem?.content || doc.content || "")}
          changes={changes?.view}
          editable={!underRevision}
          reviewBar={planReview.review ? <PlanReviewBar review={planReview.review} reviewKey={`doc:${doc._id}`} shownHash={planReview.shownHash} changes={changes} /> : undefined}
          titleInBody
          backHref="/docs"
          linkedObjectId={doc._id}
          ownerConversationId={(doc as any).conversation_id}
          placeholder="Start typing or insert using /"
          cliEditedAt={(doc as any).cli_edited_at}
          contentReady={!!detail}
          drafting={{ overflow: true }}
          topBarLeft={
            <>
              <DocTypeSelector value={doc.doc_type} onChange={handleTypeChange} />
              {doc.pinned && <Star className="w-3 h-3 text-sol-yellow fill-current" />}
              <WatchButton entityType="doc" entityId={doc._id} />
              <DocDates doc={doc} variant="full" className="text-xs text-sol-text-dim" />
            </>
          }
          topBarRight={
            <>
              <ShareControl label="doc" path={`/docs/${doc._id}`} publicShare={{ kind: "doc", id: doc._id, token: (doc as any).share_token, team: policyTeamOf("docs", doc) }} />
              <button
                onClick={handlePin}
                className={`p-1.5 rounded-md transition-colors ${doc.pinned ? "text-sol-yellow" : "text-sol-text-dim hover:text-sol-yellow"}`}
                title={doc.pinned ? "Unstar" : "Star (keeps it on your shelf)"}
              >
                <Star className={`w-3.5 h-3.5 ${doc.pinned ? "fill-current" : ""}`} />
              </button>
              <button
                onClick={handleArchive}
                className="p-1.5 rounded-md text-sol-text-dim hover:text-sol-red transition-colors"
                title="Archive"
              >
                <Archive className="w-3.5 h-3.5" />
              </button>
            </>
          }
          metaContent={
            <div className="flex items-center gap-4 text-xs text-sol-text-dim flex-wrap">
              {(doc as any).author_image && (() => {
                const authorContent = (
                  <span className="flex items-center gap-1.5 hover:opacity-80">
                    <img
                      src={(doc as any).author_image}
                      alt={(doc as any).author_name || ""}
                      className="w-4 h-4 rounded-full object-cover"
                    />
                    <span className="text-sol-text-muted">{(doc as any).author_name}</span>
                  </span>
                );
                return (doc as any).author_username
                  ? <Link href={`/team/${(doc as any).author_username}`}>{authorContent}</Link>
                  : authorContent;
              })()}
              {doc.labels && doc.labels.length > 0 && (
                <span className="flex items-center gap-1.5">
                  <Tag className="w-3 h-3" />
                  {doc.labels.map((l: string) => (
                    <Link key={l} href={`/docs?label=${encodeURIComponent(l)}`}>
                      <Badge
                        variant="outline"
                        className="text-meta border-sol-border/50 text-sol-text-muted hover:brightness-90 transition-all cursor-pointer"
                      >
                        {l}
                      </Badge>
                    </Link>
                  ))}
                </span>
              )}
            </div>
          }
          footerContent={
            ((doc as any).related_conversations?.length > 0 || conversation) ? (
              <div>
                <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-3">
                  Sessions
                </h2>
                <div className="space-y-1.5">
                  {((doc as any).related_conversations ||
                    (conversation ? [conversation] : [])
                  ).map((conv: any) => (
                    <FeedCard
                      key={conv._id}
                      conv={conv as any}
                      showActor={false}
                      onNavigate={() => openLinkedSession(conv)}
                    />
                  ))}
                </div>
              </div>
            ) : undefined
          }
        >
          {hasRelatedContent && (
            <>
              <EntryTimeline entries={docEntries} className="mb-8" />

              {(doc as any).active_plan && (
                <div className="mb-8">
                  <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-3">
                    Plan
                  </h2>
                  <Link
                    href={`/plans/${(doc as any).active_plan._id}`}
                    className="flex items-center gap-2.5 px-4 py-3 border border-sol-border/20 rounded-lg hover:bg-sol-bg-alt/50 transition-colors group"
                  >
                    <CircleDot className="w-4 h-4 text-sol-cyan flex-shrink-0" />
                    <span className="text-sm font-medium text-sol-text group-hover:text-sol-cyan transition-colors">
                      {(doc as any).active_plan.title}
                    </span>
                    <Badge
                      variant="outline"
                      className={`text-meta px-1.5 py-0 text-sol-cyan border-sol-cyan/30 ml-auto ${modernPill({ tone: "cyan" })}`}
                    >
                      {(doc as any).active_plan.status}
                    </Badge>
                  </Link>
                </div>
              )}

              {relatedTasks.length > 0 && (
                <div className="mb-8">
                  <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-3">
                    Related Tasks
                  </h2>
                  <div className="border border-sol-border/20 rounded-lg divide-y divide-sol-border/10 overflow-hidden">
                    {relatedTasks.map((task: any) => {
                      const status = statusVisual(taskStatusOf(task, taskStatuses), taskStatuses);
                      const priority = taskPriority(task.priority);
                      const StatusIcon = status.icon;
                      const PriorityIcon = priority.icon;
                      return (
                        <Link
                          key={task._id}
                          href={`/tasks/${task._id}`}
                          className="flex items-center gap-3 px-4 py-3 hover:bg-sol-bg-alt/50 transition-colors"
                        >
                          <StatusIcon className={`w-4 h-4 flex-shrink-0 ${status.color}`} />
                          <ShortId id={task.short_id} className="text-xs text-sol-text-dim w-16" />
                          <span className="flex-1 text-sm text-sol-text truncate">
                            {task.title}
                          </span>
                          <Badge
                            variant="outline"
                            className={`text-meta px-1.5 py-0 ${status.color} border-current/30 ${modernPill({ tone: modernToneOf(status.color) })}`}
                          >
                            {status.label}
                          </Badge>
                          <PriorityIcon className={`w-3.5 h-3.5 flex-shrink-0 ${priority.color}`} />
                        </Link>
                      );
                    })}
                  </div>
                </div>
              )}

              {childDocs.length > 0 && (
                <div className="mb-8">
                  <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-3">
                    Sub-pages
                  </h2>
                  <div className="border border-sol-border/20 rounded-lg divide-y divide-sol-border/10 overflow-hidden">
                    {childDocs.map((child) => {
                      const typeConf = docTypeStyle(child.doc_type);
                      return (
                        <Link
                          key={child._id}
                          href={`/docs/${child._id}`}
                          className="flex items-center gap-3 px-4 py-3 hover:bg-sol-bg-alt/50 transition-colors"
                        >
                          <svg className="w-4 h-4 flex-shrink-0 text-sol-text-dim" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                          </svg>
                          <span className="flex-1 text-sm text-sol-text truncate">
                            {(child as any).display_title || child.title || "Untitled"}
                          </span>
                          <span className={`text-meta ${typeConf.color}`}>{docTypeLabel(child.doc_type)}</span>
                        </Link>
                      );
                    })}
                  </div>
                </div>
              )}

              {backlinks.length > 0 && (
                <div className="mb-8">
                  <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-3">
                    Backlinks
                  </h2>
                  <div className="border border-sol-border/20 rounded-lg divide-y divide-sol-border/10 overflow-hidden">
                    {backlinks.map((bl) => (
                      <Link
                        key={bl._id}
                        href={`/docs/${bl._id}`}
                        className="flex items-center gap-3 px-4 py-3 hover:bg-sol-bg-alt/50 transition-colors"
                      >
                        <svg className="w-4 h-4 flex-shrink-0 text-sol-cyan/60" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m9.686-5.781a4.5 4.5 0 00-6.364-6.364L4.5 8.25a4.5 4.5 0 006.364 6.364l4.5-4.5z" />
                        </svg>
                        <span className="flex-1 text-sm text-sol-text truncate">
                          {(bl as any).display_title || bl.title || "Untitled"}
                        </span>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </DocumentDetailLayout>
    </div>
  );
}
