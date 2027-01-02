// Sessions a tool signs in with, apart from the ones people start themselves:
// a dev server signing its page in, `cast app as-user`. Each carries a mark
// saying which tool, machine and port made it, ends within hours, and is ended
// by the tool that made it (verification.ts endToolSessions).
import { v, type Infer } from "convex/values";

export const toolSessionMark = v.object({
  kind: v.union(v.literal("dev_server"), v.literal("as_user")),
  machine: v.string(),
  port: v.optional(v.number()),
});
export type ToolSessionMark = Infer<typeof toolSessionMark>;

const HOUR = 60 * 60 * 1000;
/** as-user is shorter: it signs in as a named person. */
export const TOOL_SESSION_MS: Record<ToolSessionMark["kind"], number> = { dev_server: 12 * HOUR, as_user: 2 * HOUR };

export const sameTool = (a: ToolSessionMark | undefined, b: ToolSessionMark): boolean =>
  !!a && a.kind === b.kind && a.machine === b.machine && a.port === b.port;
