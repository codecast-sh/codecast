"use client";
// /edition: a daily edition of what the team shipped and why
// (docs/proposals/changes-page.md). It lived at /changes, which now lists the
// changes themselves and forwards an edition's old links here. The route holds
// the page's two gates, so they survive whatever ChangesPage becomes: the
// edition is written for a team, and only for a team that turned it on. Every entry point is
// hidden when the flag is off, so the gates only meet a direct URL or a
// stale tab.
import type { ReactNode } from "react";
import { AuthGuard } from "../../components/AuthGuard";
import { DashboardLayout } from "../../components/DashboardLayout";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { TeamFeatureOff } from "../../components/TeamFeatureOff";
import { ChangesPage } from "../../components/changes/ChangesPage";
import { useTeamFeature } from "../../lib/teamFeatures";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";

export function EditionGate({ children }: { children: ReactNode }) {
  const t = useT();
  const hasTeam = useInboxStore((s) => !!s.clientState.ui?.active_team_id);
  const on = useTeamFeature("changes");
  if (!hasTeam) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-8">
        <p className="max-w-sm text-center text-sm text-sol-text">
          {t("The daily edition is written for a team. Join or create one to see it.")}
        </p>
      </div>
    );
  }
  return on ? <>{children}</> : <TeamFeatureOff feature="changes" />;
}

export default function EditionRoute() {
  return (
    <AuthGuard>
      <DashboardLayout>
        <ErrorBoundary name="Daily edition">
          <EditionGate>
            <ChangesPage />
          </EditionGate>
        </ErrorBoundary>
      </DashboardLayout>
    </AuthGuard>
  );
}
