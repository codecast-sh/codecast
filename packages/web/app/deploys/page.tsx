"use client";
// /deploys: one deploy target's own page (deploys.md DP12): what runs on it, what ships toward it, what waits and went out,
// and where it is sent, paused and rolled back. Every change and every target at once are on /changes, where an address
// that names no target goes.
import { useRouter, useSearchParams } from "next/navigation";
import { AuthGuard } from "../../components/AuthGuard";
import { DashboardLayout } from "../../components/DashboardLayout";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { DeploysPage } from "../../components/deploys/DeploysPage";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { FOCUS_PARAMS, LINK_PARAMS, everyChangeHref, focusOf, mineOf, viewOf } from "../../lib/deploys/focus";
import { useRememberedFilters } from "../../lib/rememberedFilters";

function TargetPage() {
  const params = useSearchParams();
  const focus = focusOf(params);
  // A link opens as it names; one that names no view opens the viewer's last view and Mine (lib/rememberedFilters).
  const opened = useRememberedFilters("deploys", LINK_PARAMS, params);
  // A new link while the page is open (another chip clicked) opens it afresh at that thing.
  const linkKey = ["team", "repo", "target", ...FOCUS_PARAMS].map((k) => params.get(k) ?? "").join("|");
  return <DeploysPage key={linkKey} initialTarget={params.get("target")} initialTeam={params.get("team")} initialDeploy={params.get("deploy")} initialFocus={focus} initialShow={viewOf(opened, focus)} initialMine={mineOf(opened)} initialRepo={params.get("repo")} initialProjects={params.get("projects")} />;
}

/** The target's page, or nothing while an address that names none is on its way to every change. */
export function DeploysEntry() {
  const router = useRouter();
  const every = everyChangeHref(useSearchParams());
  useWatchEffect(() => { if (every) router.replace(every); }, [every, router]);
  return every ? null : <TargetPage />;
}

export default function DeploysRoute() {
  return (
    <AuthGuard>
      <DashboardLayout>
        <ErrorBoundary name="Deploys">
          <DeploysEntry />
        </ErrorBoundary>
      </DashboardLayout>
    </AuthGuard>
  );
}
