// The routes for the person's own mail and texts (docs/proposals/personal-integrations.md),
// registered from http.ts in one call.
import type { HttpRouter } from "convex/server";
import { api } from "../_generated/api";
import { registerCliRoute } from "./cliRoute";
import { registerMailRoutes } from "../mailCli";
import { registerImsgRoutes } from "../imsgCli";
import { registerImsgEventRoutes } from "../imsgEvents";
import { WHISK_EVENTS_PATH, whiskEventsHttp } from "../whiskEvents";
import { LINQ_WEBHOOK_PATH, linqWebhook } from "../channels/linqInbound";

export function registerPersonalRoutes(http: HttpRouter): void {
  // New mail from Whisk, signed with the app secret (whiskEvents.ts): fires the owner's `mail` triggers.
  http.route({ path: WHISK_EVENTS_PATH, method: "POST", handler: whiskEventsHttp });
  // Codecast's own iMessage number (Linq), signed with LINQ_WEBHOOK_SECRET (channels/linqInbound.ts).
  http.route({ path: LINQ_WEBHOOK_PATH, method: "POST", handler: linqWebhook });
  // `cast text <me|@handle> "<msg>"`: an agent texts its person or a teammate who paired a phone.
  registerCliRoute(http, "/cli/text/send", (ctx, body) => ctx.runMutation(api.channels.textRail.textFromCli, body));
  // CLIs released before `cast text @handle` post here; an alias to the caller's own phone.
  registerCliRoute(http, "/cli/text/me", (ctx, body) => ctx.runMutation(api.channels.textRail.textMeFromCli, body));
  // `cast alert "<title>" "<body>"`: an agent alerts the person who owns its session, and no one else.
  registerCliRoute(http, "/cli/alert", (ctx, body) => ctx.runMutation(api.notificationRouter.alertFromCli, body));
  // `cast mail`: the person's mail through Whisk, private sessions only (mailCli.ts).
  registerMailRoutes(http);
  // `cast imsg`: the privacy and send-approval checks the Mac asks before it reads or sends texts (imsgCli.ts).
  registerImsgRoutes(http);
  // The daemon's new-text envelopes (no body), firing the owner's `imessage` triggers (imsgEvents.ts).
  registerImsgEventRoutes(http);
}
