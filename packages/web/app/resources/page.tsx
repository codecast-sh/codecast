// /resources: every machine you run, what it spends, and which sessions spend it.
import { useSearchParams } from "next/navigation";
import MigratePanel from "../settings/migrate/page";
import { AuthGuard } from "../../components/AuthGuard";
import { ResourceMonitor } from "../../components/resources/ResourceMonitor";
import { useResourceMonitor } from "../../hooks/useResourceMonitor";
import { useResourceActions } from "../../hooks/useResourceActions";
import { useWorkQueueOn, useWorkQueueView } from "../../hooks/useWorkQueue";

function ResourcesView() {
  const offload = useSearchParams().get("offload") ?? undefined;
  const data = useResourceMonitor(offload);
  const { actions, plans } = useResourceActions(data.sessions, data.plans, data.batches, data.now, data.rehearsals);
  const queueOn = useWorkQueueOn();
  const queue = useWorkQueueView(queueOn);
  return (
    <div className="h-full min-h-0">
      <ResourceMonitor
        machines={data.machines}
        sessions={data.sessions}
        ready={data.ready}
        now={data.now}
        plans={plans}
        plansPending={data.plansPending}
        runs={data.runs}
        actions={actions}
        openOffload={offload}
        loadByConversation={data.loadByConversation}
        renderMigration={(sourceId, initialPercent) => (
          <MigratePanel key={sourceId} sourceId={sourceId} sampledCandidates={data.sampledCandidates}
            excluded={data.excluded} initialPercent={initialPercent} loads={data.loadByConversation(sourceId)} />
        )}
        queue={queue}
        openQueue={queueOn && typeof window !== "undefined" && window.location.hash === "#queue"}
      />
    </div>
  );
}

export default function ResourcesPage() {
  return (
    <AuthGuard>
      <ResourcesView />
    </AuthGuard>
  );
}
