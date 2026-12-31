"use client";
// /changes: every code change of the workspace (docs/architecture/changes.md CH13), open to whoever may read the
// workspace, with no feature flag. The daily edition lived at this address: a link that names a view of it goes there.
import { useRouter, useSearchParams } from "next/navigation";
import { AuthGuard } from "../../components/AuthGuard";
import { ChangeListPage } from "../../components/changes/ChangeListPage";
import { DashboardLayout } from "../../components/DashboardLayout";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { editionHref } from "../../lib/changesEdition";

/** The list, or nothing while an old edition link is on its way to the edition. */
export function ChangesEntry() {
  const router = useRouter();
  const query = useSearchParams()?.toString() ?? "";
  const edition = editionHref(`/changes${query ? `?${query}` : ""}`);
  useWatchEffect(() => { if (edition) router.replace(edition); }, [edition, router]);
  return edition ? null : <ChangeListPage />;
}

export default function ChangesRoute() {
  return (
    <AuthGuard>
      <DashboardLayout>
        <ErrorBoundary name="Changes">
          <ChangesEntry />
        </ErrorBoundary>
      </DashboardLayout>
    </AuthGuard>
  );
}
