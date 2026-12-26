import { captureError, Sentry } from './analytics';

/**
 * Report an error without the console lines Sentry attaches to each report.
 * For a report that names only what is safe to name, right after the code
 * logged the raw error: the console line would carry the server's text, and
 * with it whatever the person typed. The scope's own step runs last, after the
 * phone's native side has added its copy of the same lines.
 *
 * The rest is lib/analytics' own captureError: the same server, opt-out and
 * regulated-data rules, and nothing at all on a build without Sentry.
 */
export function captureWithoutConsole(error: Error, context?: Record<string, unknown>): void {
  if (!Sentry) return captureError(error, context);
  Sentry.withScope((scope) => {
    scope.addEventProcessor((event) => ({ ...event, breadcrumbs: event.breadcrumbs?.filter((b) => b.category !== 'console') }));
    captureError(error, context);
  });
}
