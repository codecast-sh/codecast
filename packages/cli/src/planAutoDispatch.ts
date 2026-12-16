// Active plans whose bound workflow has not started yet, named once each in the
// daemon log. Polled every minute; skipped while the token is rejected.
export function startPlanAutoDispatchLog(o: {
  config: { auth_token?: string; convex_url?: string };
  paused: () => boolean;
  log: (line: string) => void;
}): void {
  const notified = new Set<string>();
  const check = async () => {
    if (!o.config.auth_token || o.paused()) return;
    const siteUrl = (o.config.convex_url || "").replace(".cloud", ".site");
    const resp = await fetch(`${siteUrl}/cli/plans/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: o.config.auth_token, status: "active" }),
    });
    const data = await resp.json() as any;
    const plans = Array.isArray(data) ? data : (data?.plans || []);
    for (const plan of plans) {
      if (plan.workflow_id && !plan.workflow_run_id && !notified.has(plan.short_id)) {
        notified.add(plan.short_id);
        o.log(`[AUTO-DISPATCH] Plan ${plan.short_id} has workflow ready — start from web UI or: cast workflow run --plan ${plan.short_id}`);
      }
    }
  };
  setInterval(() => { check().catch(() => {}); }, 60_000);
}
