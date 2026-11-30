"use client";
// /ci/<owner>/<repo>/<sha>: one commit's CI, ours beside GitHub's (components/ci/CommitCiPage).
import { useParams } from "next/navigation";
import { AuthGuard } from "../../../../../components/AuthGuard";
import { DashboardLayout } from "../../../../../components/DashboardLayout";
import { ErrorBoundary } from "../../../../../components/ErrorBoundary";
import { CommitCiPage } from "../../../../../components/ci/CommitCiPage";

export default function CommitCiRoute() {
  const params = useParams();
  const repository = `${params.owner as string}/${params.repo as string}`;
  const sha = params.sha as string;
  return (
    <AuthGuard>
      <DashboardLayout>
        <ErrorBoundary name="Commit CI">
          <CommitCiPage key={`${repository}@${sha}`} repository={repository} sha={sha} />
        </ErrorBoundary>
      </DashboardLayout>
    </AuthGuard>
  );
}
