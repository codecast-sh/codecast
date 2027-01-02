"use client";

import { flowName } from "@codecast/shared/contracts/flowPool";
import Link from "next/link";
import { useDynamicRuns } from "../../hooks/useSyncWorkflows";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { AuthGuard } from "../../components/AuthGuard";
import { DashboardLayout } from "../../components/DashboardLayout";
import { WorkflowRunNodes } from "../../components/WorkflowRunNodes";
import { wfStatusMeta, wfFmtTokens } from "../../lib/workflowRun";
import { AppLoader } from "../../components/AppLoader";
import { ExternalLink, Workflow } from "lucide-react";
import type { ReactNode } from "react";
import { lazy } from "../../lib/lazyNamed";
import { useTitlebarHead } from "../../hooks/useTitlebarHead";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { PageFrame, PageHeader } from "../../components/ui/page-header";

const api = _api as any;

function timeAgo(ts?: number): string {
  if (!ts) return "";
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function RunCard({ run }: { run: any }) {
  const sm = wfStatusMeta(run.status);
  const agentCount = run.agent_count ?? (run.node_statuses || []).length;
  return (
    <div className="rounded-xl border border-sol-cyan/20 bg-sol-cyan/[0.04] overflow-hidden">
      <div className="flex items-center gap-2.5 px-4 py-2.5 border-b border-sol-cyan/15">
        <Workflow className="w-4 h-4 text-sol-cyan flex-shrink-0" />
        <span className="text-sm font-semibold text-sol-text truncate">{flowName({ label: run.workflow_label, name: run.workflow_name }, "workflow")}</span>
        <div className="ml-auto flex items-center gap-3 text-meta text-sol-text-dim flex-shrink-0">
          <span>{agentCount} agents</span>
          {run.total_tokens ? <span>{wfFmtTokens(run.total_tokens)} tok</span> : null}
          <span>{timeAgo(run.updated_at || run.created_at)}</span>
          <span className={`flex items-center gap-1 ${sm.cls}`}>
            {sm.dot ? <span className={`w-1.5 h-1.5 rounded-full ${sm.dot}`} /> : sm.icon}
            {run.status}
          </span>
          {run.primary_conversation_id && (
            <Link
              href={`/conversation/${run.primary_conversation_id}`}
              className="text-sol-cyan hover:text-sol-cyan flex items-center gap-0.5 hover:underline underline-offset-2"
            >
              view <ExternalLink className="w-3 h-3" />
            </Link>
          )}
        </div>
      </div>
      <div className="px-2 py-2">
        <WorkflowRunNodes run={run} />
      </div>
    </div>
  );
}

/** `tabs`: the Workflows page's section switch, when this is one of its tabs. */
export function WorkflowsDashboardContent({ tabs }: { tabs?: ReactNode }) {
  // Store-fed (hooks/useSyncWorkflows): the dashboard paints from cached
  // runs; the loader shows only for a genuinely cold cache.
  const { runs: runRows, ready } = useDynamicRuns();
  const runs = ready || runRows.length > 0 ? runRows : undefined;
  const titlebarRef = useTitlebarHead<HTMLDivElement>();
  // Modern keeps its header (and the page's tabs in it) while a cold cache loads.
  const modern = useIsModernStyle();
  if (runs === undefined && !modern) return <AppLoader className="min-h-[16rem] h-full" />;
  const legacy = (
    <div ref={titlebarRef} className="flex items-baseline gap-2 mb-5">
      <Workflow className="w-4 h-4 text-sol-cyan self-center" />
      <h1 className="text-lg font-semibold text-sol-text">Workflows</h1>
      <span className="ml-auto text-xs text-sol-text-dim font-mono">{runs?.length}</span>
    </div>
  );
  return (
    <PageFrame
      header={<PageHeader legacy={legacy} title="Workflows" icon={Workflow} count={runs?.length} tabs={tabs} />}
      legacyScroll="h-full overflow-y-auto bg-sol-bg"
      legacyColumn="max-w-3xl mx-auto px-6 py-6"
      column="max-w-3xl mx-auto px-4 sm:px-6 py-6"
    >
        {runs === undefined ? <AppLoader className="min-h-[16rem]" /> : runs.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-24 text-center">
            <Workflow className="w-8 h-8 text-sol-text-dim" />
            <p className="text-sm text-sol-text-muted">No workflow runs yet</p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {runs.map((r: any) => <RunCard key={r._id} run={r} />)}
          </div>
        )}
    </PageFrame>
  );
}

// Modern's /workflows is the whole Workflows page (Routines, Runs, Dynamic,
// its tabs in the header), the page the rail's Workflows row promises.
// Classic keeps this address for the dynamic runs alone.
const WorkflowsPage = lazy(() => import("./page"));

export default function WorkflowsDashboard() {
  return useIsModernStyle() ? <WorkflowsPage /> : <ClassicWorkflowsDashboard />;
}

function ClassicWorkflowsDashboard() {
  return (
    <AuthGuard>
      <DashboardLayout>
        <WorkflowsDashboardContent />
      </DashboardLayout>
    </AuthGuard>
  );
}
