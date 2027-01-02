// The CLI's row shape for `cast decide ls`/`show` and the ladder listings (sessionDecisions), with the parks on an
// open one laid on by lib/decisionParkView.
import type { Doc } from "../_generated/dataModel";
import { artifactUrl } from "./artifactRules";
import { readState } from "./cardReaders";
import { resolvedSummary } from "./decisionAccess";

type DecisionRow = Doc<"session_decisions">;

export function cliRowShape(r: DecisionRow, conversation?: any) {
  return {
    id: r._id,
    short_id: r.short_id,
    question: r.question,
    kind: r.kind ?? "single",
    category: r.category,
    // An option page (the-line.md L6) prints as a url; the slug stays for edits.
    options: r.options.map((o) => (o.page_slug ? { ...o, page_url: artifactUrl(o.page_slug) } : o)),
    form: r.form,
    blocking: r.blocking,
    silent: r.silent,
    trial: r.trial,
    default_option: r.default_option,
    impact: r.impact,
    impact_reason: r.impact_reason,
    until: r.until,
    task_id: r.task_id,
    station: r.station,
    // The run whose gate posted the card, which a resume does not clear (the run's own gate_decision_id it does):
    // a flow reads a task's own gate cards by it, as Land's personAuthorized does.
    workflow_run_id: r.workflow_run_id,
    stack_id: r.stack_id,
    // The card's page, which `cast decide show` prints (sd-5588's was invisible there).
    report_slug: r.report_slug,
    today_shots: r.today_shots,
    report_url: r.report_slug ? artifactUrl(r.report_slug) : undefined,
    read: readState(r),
    holder: r.holder,
    hops: r.hops,
    answered_by: r.answered_by,
    answer_json: r.answer_json,
    answer_unconfirmed: r.answer_unconfirmed,
    created_at: r.created_at,
    updated_at: r.updated_at,
    resolved_at: r.resolved_at,
    // How far the session has run past an open ask — the staleness signal
    // the CLI prints so the poster can cancel questions the work outgrew.
    messages_since:
      conversation && r.status === "pending" && r.asked_message_count !== undefined
        ? Math.max(0, conversation.message_count - r.asked_message_count)
        : undefined,
    ...resolvedSummary(r),
  };
}
