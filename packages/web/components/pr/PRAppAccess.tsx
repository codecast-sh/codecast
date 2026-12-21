// The band under a pull request's header when the team's GitHub App could not serve it: not installed on the
// repository, or installed and refused. It reads the row (`github_app_access`, set by the webhook that tried), so it
// paints from the store. The press mints the install URL on the server, as the integrations card does.
import { AlertTriangle } from "lucide-react";
import { APP_DESCRIPTORS } from "@codecast/shared/contracts";
import { appAccessMeta } from "../../lib/prView";
import { useAppConnection } from "../../lib/integrations";

export function PRAppAccess({ access, authed }: { access: string | undefined | null; authed: boolean }) {
  const { connect, busy, error } = useAppConnection(APP_DESCRIPTORS.github, undefined, "team");
  const meta = appAccessMeta(access);
  if (!meta) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-sol-border bg-sol-bg-highlight/30 px-4 py-2 text-xs text-sol-text-muted" role="status">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-sol-yellow" />
      <span className="text-sol-text">{meta.words}</span>
      {authed && (
        <button type="button" disabled={busy} onClick={() => void connect()} className="rounded border border-sol-border px-2 py-0.5 text-sol-cyan hover:bg-sol-bg-highlight disabled:opacity-50">
          {meta.install}
        </button>
      )}
      {error && <span className="text-sol-red">{error}</span>}
    </div>
  );
}
