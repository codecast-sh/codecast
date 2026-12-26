// What each tracker's payload says of its own fields (docs/architecture/issue-sync.md S14).
//
// Pure: no Convex, no network. Each function reads one provider's payload and
// answers, per field of that provider's description (shared/contracts/trackerFields):
//   a value   the payload carries it
//   null      the payload carries it as empty: the field is cleared
//   (absent)  the payload does not carry the field at all: whatever we hold stays
// A key that is simply not in the payload is never an empty field, because a
// webhook or a list is free to leave out what it does not send.
//
// Sources, checked against the providers' own descriptions, not memory:
//   GitHub  REST `issue` (api.github.com OpenAPI, components.schemas.issue) and the `issues` webhook's
//           `issue` (x-webhooks issues-opened .. issues-typed): `milestone` (nullable object: title, html_url)
//           and `type` (nullable issue-type object: name). Linked pull requests are in neither payload.
//   Linear  GraphQL `Issue` (linear/linear packages/sdk/src/schema.graphql: cycle, estimate, project,
//           projectMilestone, dueDate) and `IssueWebhookPayload` of the same file, which carries the
//           same names plus cycleId, projectId, projectMilestoneId.
//   Kaneo   the task row of apps/api/src/database/schema.ts (startDate, dueDate: timestamps, nullable),
//           returned by the board and `GET /task/{id}` (task/controllers/get-tasks.ts, get-task.ts).

import { trackerFieldSpecs, trackerFieldValue, type TrackerFieldValue } from "@codecast/shared/contracts/trackerFields";

/** Per field key: a value, null (cleared) or absent (not carried). */
export type NormalizedFields = Record<string, TrackerFieldValue | null>;

const has = (obj: any, key: string): boolean => !!obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);

function put(out: NormalizedFields, provider: string, key: string, raw: Parameters<typeof trackerFieldValue>[1] | null) {
  const spec = trackerFieldSpecs(provider).find((s) => s.key === key);
  if (!spec) return;
  if (raw === null) {
    out[key] = null;
    return;
  }
  // A value this build cannot read (a date in a format it does not know) says nothing: the old value stays
  // rather than being cleared on a guess.
  const value = trackerFieldValue(spec, raw);
  if (value) out[key] = value;
}

/** `null` and `undefined` in a payload both mean empty, but only a key that is there says anything. */
const empty = (v: unknown): boolean => v === null || v === undefined;

export function githubFields(issue: any): NormalizedFields {
  const out: NormalizedFields = {};
  if (has(issue, "milestone")) {
    const m = issue.milestone;
    put(out, "github", "milestone", empty(m) ? null : { text: m.title, url: m.html_url });
  }
  if (has(issue, "type")) {
    const t = issue.type;
    put(out, "github", "issue_type", empty(t) ? null : { text: t.name });
  }
  return out;
}

export function linearFields(data: any): NormalizedFields {
  const out: NormalizedFields = {};
  // The nested object when the payload sends it, else an id that says there is none. An id alone names
  // something we cannot show, so it says nothing.
  const nested = (obj: string, id: string): { state: "carried"; value: any } | { state: "cleared" } | { state: "absent" } => {
    if (has(data, obj)) return empty(data[obj]) ? { state: "cleared" } : { state: "carried", value: data[obj] };
    if (has(data, id) && empty(data[id])) return { state: "cleared" };
    return { state: "absent" };
  };
  const cycle = nested("cycle", "cycleId");
  if (cycle.state === "cleared") put(out, "linear", "cycle", null);
  if (cycle.state === "carried") {
    const c = cycle.value;
    // A cycle with no name is "Cycle 12" in Linear; the screen's own label says "Cycle", so the value is "#12".
    put(out, "linear", "cycle", { text: c.name || (typeof c.number === "number" ? `#${c.number}` : undefined) });
  }
  if (has(data, "estimate")) put(out, "linear", "estimate", empty(data.estimate) ? null : { number: data.estimate });
  const project = nested("project", "projectId");
  if (project.state === "cleared") put(out, "linear", "project", null);
  if (project.state === "carried") put(out, "linear", "project", { text: project.value.name, url: project.value.url });
  // `milestone` is the deprecated name of `projectMilestone` in the webhook; only the current one is read.
  const milestone = nested("projectMilestone", "projectMilestoneId");
  if (milestone.state === "cleared") put(out, "linear", "project_milestone", null);
  if (milestone.state === "carried") put(out, "linear", "project_milestone", { text: milestone.value.name });
  if (has(data, "dueDate")) put(out, "linear", "due_date", empty(data.dueDate) ? null : { date: data.dueDate });
  return out;
}

export function kaneoFields(raw: any): NormalizedFields {
  const out: NormalizedFields = {};
  if (has(raw, "startDate")) put(out, "kaneo", "start_date", empty(raw.startDate) ? null : { date: String(raw.startDate) });
  if (has(raw, "dueDate")) put(out, "kaneo", "due_date", empty(raw.dueDate) ? null : { date: String(raw.dueDate) });
  return out;
}
