// The CLI routes for a card's independent read (decisionReaders.ts), kept out of http.ts, which may not grow.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";

export function registerDecisionReaderRoutes(http: HttpRouter): void {
  // The asker names the readers it started for the card's current version.
  registerCliRoute(http, "/cli/decide/readers", (ctx, body) =>
    ctx.runMutation(api.decisionReaders.registerReaders, { api_token: body.api_token, decision_id: body.decision_id, session_id: body.session_id, version: body.version, readers: body.readers }),
  );
  // Each reader records its verdict on the version it read.
  registerCliRoute(http, "/cli/decide/read", (ctx, body) =>
    ctx.runMutation(api.decisionReaders.readVerdict, { api_token: body.api_token, decision_id: body.decision_id, session_id: body.session_id, verdict: body.verdict, findings: body.findings ?? "", ...(typeof body.version === "number" ? { version: body.version } : {}) }),
  );
}
