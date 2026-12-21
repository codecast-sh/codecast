// `cast alert`: an agent's alert to the person who owns its session. The CLI
// checks these limits before it posts, and Convex checks them again
// (notificationRouter.agentNoticeCore), so both refuse the same input.

/** The alert's one-line title, shown as the banner's subtitle. */
export const AGENT_NOTICE_TITLE_MAX = 120;
/** The alert's body, short enough to read on a lock screen. */
export const AGENT_NOTICE_BODY_MAX = 1_000;
/** A link longer than this is not one a person taps. */
export const AGENT_NOTICE_LINK_MAX = 2_000;
/** Alerts one session may send inside one window. */
export const AGENT_NOTICE_PER_WINDOW = 5;
/** Alerts one person may receive across all their sessions inside one window. */
export const AGENT_NOTICE_USER_PER_WINDOW = 20;
export const AGENT_NOTICE_WINDOW_MS = 10 * 60_000;

export type AgentNoticeCheck =
  | { ok: true; title: string; body: string; link?: string }
  | { ok: false; error: string };

/**
 * Where an alert may send its reader: an https page, or a path inside
 * codecast ("/tasks/ct-12"). Anything else (http, javascript:, a
 * protocol-relative "//host", a URL with a user name in it) is refused.
 */
export function checkAgentNoticeLink(raw: string): { ok: true; link: string } | { ok: false; error: string } {
  const link = raw.trim();
  const refuse = { ok: false as const, error: "--link must be an https URL or a codecast path such as /tasks/ct-12" };
  if (!link || link.length > AGENT_NOTICE_LINK_MAX) return refuse;
  if (/[\s\u0000-\u001f\u007f\\]/.test(link)) return refuse;
  if (link.startsWith("/")) return link.startsWith("//") ? refuse : { ok: true, link };
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return refuse;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return refuse;
  return { ok: true, link: url.href };
}

/** The title, body and link as they will be sent, or why they cannot be. */
export function checkAgentNotice(args: { title: string; body?: string; link?: string }): AgentNoticeCheck {
  const title = args.title.replace(/\s+/g, " ").trim();
  const body = (args.body ?? "").trim();
  if (!title) return { ok: false, error: "An alert needs a title" };
  if (title.length > AGENT_NOTICE_TITLE_MAX) return { ok: false, error: `The title can be at most ${AGENT_NOTICE_TITLE_MAX} characters` };
  if (body.length > AGENT_NOTICE_BODY_MAX) return { ok: false, error: `The body can be at most ${AGENT_NOTICE_BODY_MAX} characters; put the rest in the session` };
  if (args.link === undefined || args.link === "") return { ok: true, title, body };
  const link = checkAgentNoticeLink(args.link);
  return link.ok ? { ok: true, title, body, link: link.link } : link;
}
