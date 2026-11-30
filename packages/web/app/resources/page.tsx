// /resources: every machine you run, what it spends, and which sessions spend it.
import { useSearchParams } from "next/navigation";
import { AuthGuard } from "../../components/AuthGuard";
import { ResourceMonitor } from "../../components/resources/ResourceMonitor";
import { useResourceMonitor } from "../../hooks/useResourceMonitor";
import { useResourceActions } from "../../hooks/useResourceActions";
import { useWorkQueueOn, useWorkQueueView } from "../../hooks/useWorkQueue";

function ResourcesView() {
  const data = useResourceMonitor();
  const { actions, plans } = useResourceActions(data.sessions, data.plans, data.batches, data.now, data.rehearsals);
  const offload = useSearchParams().get("offload") ?? undefined;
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
        runs={data.runs}
        actions={actions}
        openOffload={offload}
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
