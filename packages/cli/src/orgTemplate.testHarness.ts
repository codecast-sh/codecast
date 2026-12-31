// The fake codecast API and template folders the org template tests run
// against: one in-memory server that answers every endpoint the template
// commands call, a template folder builder, and an installed-and-reconciled
// fixture. Shared so the template tests can live in more than one file.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultTrustFor } from "@codecast/shared/contracts/roleAutonomy";
import { applyProposalChanges, extractOrgProposal } from "@codecast/shared/contracts/orgProposal";
import { withTemplateLoader } from "@codecast/shared/contracts/orgTemplateManifest";
import { canonicalDirectory, type OrgTemplate } from "./orgTemplateArtifact";
import { installTemplate, reconcileTemplate, type TemplateOptions } from "./orgTemplateRun";
import type { OrgInitDeps } from "./orgInit";

const dirs: string[] = [];
export const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "org-template-")); dirs.push(dir); return canonicalDirectory(dir); };
export const manifest = (): OrgTemplate => ({ schemaVersion: 1, id: "growth", version: "1.2.0", name: "CMO", description: "One project CMO", role: { name: "CMO", handle: "{{instance}}-cmo", charter: "org/charter.md", caps: { hands_per_day: 4, wakes_per_day: 12, tokens_per_day: 200000 } }, routines: [{ id: "weekly", title: "CMO portfolio review", every: "7d", prompt: "org/weekly.md" }, { id: "ads", title: "Ads monitoring", every: "1d", prompt: "org/ads.md" }] });
export function folder(m = manifest()): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, "org"));
  fs.writeFileSync(path.join(root, "org-template.json"), JSON.stringify(m));
  fs.writeFileSync(path.join(root, "org/charter.md"), "Own {{project.name}} only. Read {{instance.file}}.");
  for (const r of m.routines) fs.writeFileSync(path.join(root, r.prompt), `Run ${r.id} for {{instance}} in {{project.dir}}. Read {{template.root}}.`);
  return root;
}
export class Server {
  project: any;
  roles: any[] = [];
  anchors: any[] = [];
  stacks: any[] = [];
  decisions: any[] = [];
  triggers: any[] = [];
  work: any[] = [];
  instances: any[] = [];
  lessons: any[] = [];
  learning = false;
  /** What each call of the learning pass answers, in order (H12). */
  passes: any[] = [];
  /** Published releases by digest, with the snapshot blob publish uploaded (H1). */
  releases: Record<string, { manifest: any; storage_url: string | null }> = {};
  blobs: Record<string, Uint8Array> = {};
  recordCalls: Array<{ endpoint: string; body: any }> = [];
  calls: Array<{ endpoint: string; body: any }> = [];
  failAfter?: string;
  failBefore?: string;
  pauseWorks = true;
  /** An older backend ignores `status: "paused"` on create and returns a live row. */
  honorsPausedCreate = true;
  standingPath?: string;
  /** An apply path that ignores the proposal's line (line-profile.md LP7). */
  dropsLine = false;
  dropsTrust = false;
  /** Whose row `get` answers with: Codecast's library, or a workspace's own copy. */
  templateWorkspace = "codecast";
  constructor(readonly dir: string) { this.project = { _id: "project-1", short_id: "pr-1", title: "Product", project_path: dir, workspace: "team:team-1" }; }
  deps: OrgInitDeps = {
    readWorkspace: async (team) => ({ kind: "team", teamId: team || "unrelated-active-team" }),
    writeWorkspace: async (team) => ({ kind: "team", teamId: team || "unrelated-active-team" }),
    workspaceArgs: (ws) => ws.kind === "team" ? { team_id: ws.teamId } : {},
    workspaceLabel: (ws) => ws.kind,
    webUrl: () => "https://codecast.sh/",
    callingSession: () => undefined,
    realCwd: () => this.dir,
    deviceId: () => "device-home",
    // Blob traffic outside the API: the snapshot upload and its download.
    fetchUrl: (async (url: any, init?: any) => {
      const href = String(url);
      if (href === "https://upload.test/snapshot") {
        const id = `st-${Object.keys(this.blobs).length + 1}`;
        this.blobs[id] = new Uint8Array(init.body);
        return new Response(JSON.stringify({ storageId: id }), { status: 200 });
      }
      const blob = this.blobs[href.replace("https://blob.test/", "")];
      return blob ? new Response(new Blob([blob as unknown as BlobPart]), { status: 200 }) : new Response("missing", { status: 404 });
    }) as any,
    cliPost: async (endpoint, body) => {
      this.calls.push({ endpoint, body });
      if (this.failBefore === endpoint) { this.failBefore = undefined; throw new Error("Connection lost before request"); }
      const result = this.route(endpoint, body);
      if (this.failAfter === endpoint) { this.failAfter = undefined; throw new Error("Connection lost after server success"); }
      return structuredClone(result);
    },
  };
  route(endpoint: string, body: any): any {
    switch (endpoint) {
      case "/cli/org/tree": return { workspace: body.team_id ? { kind: "team", id: body.team_id } : { kind: "user", id: "user-1" }, roles: this.roles, anchors: this.anchors };
      case "/cli/projects/get": return this.project._id === body.id ? this.project : null;
      case "/cli/stack/ls": return { stacks: this.stacks };
      case "/cli/stack/create": {
        const row = { _id: `stack-${this.stacks.length + 1}`, short_id: `ds-${this.stacks.length + 1}`, title: body.title, team_id: body.team_id, scope_user_id: body.team_id ? undefined : "user-1", status: "open" };
        this.stacks.push(row); return { id: row._id, short_id: row.short_id };
      }
      case "/cli/stack/show": return { stack: this.stacks.find((s) => s.short_id === body.stack), decisions: this.decisions };
      case "/cli/decide": {
        const row = { ...body, _id: "decision-1", short_id: "sd-1", status: "pending" }; this.decisions.push(row); return { id: row._id, short_id: row.short_id };
      }
      case "/cli/org/apply-decision": {
        const decision = this.decisions[0];
        if (decision.applied_at) return { status: "skipped", note: `already applied: ${decision.applied_note}` };
        if (decision.status !== "answered" || decision.answered_by?.kind !== "user") throw new Error("Human answer required");
        const base = extractOrgProposal(decision.context_md)!;
        const proposal: any = decision.answer_index === 1 ? applyProposalChanges(base, decision.answer_text).proposal : base;
        if (this.roles.some((r) => r.handle === proposal.handle)) return { status: "error", error: "Role handle exists" };
        // As applyRole: the proposal's caps (cards included) and its line, unless a test plays an older backend that drops the line.
        const role = { _id: "role-1", short_id: "or-1", handle: proposal.handle, name: proposal.name, scope: { project_ids: [this.project._id], plan_ids: [] }, charter: proposal.charter, caps: proposal.caps, ...(proposal.line && !this.dropsLine ? { line_workflow_slug: proposal.line } : {}), trust: !this.dropsTrust && proposal.trust ? proposal.trust : defaultTrustFor(proposal), status: "active" };
        this.roles.push(role); decision.applied_at = Date.now(); decision.applied_note = `created @${role.handle} (${role.short_id})`;
        return { status: "applied", role: { id: role._id, short_id: role.short_id }, note: decision.applied_note };
      }
      // As the server: a charter is human only from a terminal; a web hire's
      // loader is written by the template path on the row the accept wrote.
      case "/cli/role/update": {
        if (body.charter !== undefined) throw new Error("Charter changes are human only: make them from the role page in the browser");
        return this.roles.find((r) => r._id === body.role_id);
      }
      case "/cli/org/template/charter": {
        const row = this.instances.find((r) => r.instance_key === `pending:${body.project_id}:${body.instance}` && r.phase === "awaiting_host");
        if (!row) throw new Error(`No hire of ${body.instance} on this project is awaiting its host step`);
        if (row.role_id !== body.role_id) throw new Error(`The hire ${body.instance} is for another role`);
        const role = this.roles.find((r) => r._id === body.role_id)!;
        role.charter = withTemplateLoader(role.charter ?? "", body.dir, body.instance);
        return { role_id: body.role_id };
      }
      case "/cli/role/provision": {
        this.roles[0].anchor_id = "anchor-1";
        this.anchors = [{ anchor_id: "anchor-1", org_role_id: "role-1", conversation_id: "standing-1" }];
        return { anchor_id: "anchor-1", conversation_id: "standing-1" };
      }
      case "/cli/sessions": return { conversations: this.anchors.map((a) => ({ conversation_id: a.conversation_id, project_path: this.standingPath || this.dir })) };
      // As the server: a scoped read returns the triggers armed from that session plus the named ones.
      case "/cli/tasks/list": return body.originating_conversation_id === undefined && !body.refs ? this.triggers
        : this.triggers.filter((t) => (body.originating_conversation_id && t.originating_conversation_id === body.originating_conversation_id) || (body.refs ?? []).some((r: string) => r === t._id || r === t.short_id));
      case "/cli/tasks/create": {
        const row = { ...body, _id: `trigger-${this.triggers.length + 1}`, short_id: `tr-${this.triggers.length + 1}`, status: body.status === "paused" && this.honorsPausedCreate ? "paused" : "scheduled", run_at: body.status === "paused" && this.honorsPausedCreate ? undefined : body.run_at ?? Date.now(), run_count: 0 };
        this.triggers.push(row); return { task_id: row._id, short_id: row.short_id };
      }
      case "/cli/tasks/pause": { if (this.pauseWorks) this.triggers.find((t) => t._id === body.task_id).status = "paused"; return { success: this.pauseWorks }; }
      case "/cli/tasks/update": Object.assign(this.triggers.find((t) => t._id === body.task_id), body); return { success: true };
      // As applyActivate: the first run one cadence out, the install's exit 1 gate cleared.
      case "/cli/org/template/activate": {
        const t = this.triggers.find((r) => r._id === body.task_id);
        if (t.status !== "paused") return false;
        Object.assign(t, { status: "scheduled", run_at: Date.now() + t.interval_ms, ...(t.precheck === "exit 1" ? { precheck: undefined } : {}) }); return true;
      }
      case "/cli/org/template/instance": {
        const row = this.instances.find((r) => r.instance_key === body.instance_key) ?? this.instances.find((r) => r.instance === body.instance && r.project_id === body.project_id && r.phase === "awaiting_host");
        if (row) { Object.assign(row, structuredClone(body)); return row; }
        const created = { ...structuredClone(body), _id: `inst-${this.instances.length + 1}` }; this.instances.push(created); return created;
      }
      // The role page's marks live on the row (`setup_marks`); a test sets them as a person on the page would.
      case "/cli/org/template/instance-status": {
        const row = this.instances.find((r) => r.instance_key === body.instance_key);
        if (!row) throw new Error("Instance not found");
        return { ...row, setup_marks: row.setup_marks ?? {} };
      }
      case "/cli/org/template/evidence": case "/cli/org/template/report": case "/cli/org/template/setup": {
        if (!this.instances.some((r) => r.instance_key === body.instance_key)) throw new Error("Instance not found");
        this.recordCalls.push({ endpoint, body }); return { ok: true };
      }
      case "/cli/org/template/lesson": { const row = { ...body, _id: `lesson-${this.lessons.length + 1}`, status: "open" }; this.lessons.push(row); return { id: row._id, status: "open" }; }
      case "/cli/org/template/lessons": return body.instance_key ? this.lessons.filter((l) => l.instance_key === body.instance_key) : this.lessons.filter((l) => l.template_id === body.template_id);
      case "/cli/org/template/lesson-status": { const row = this.lessons.find((l) => l._id === body.lesson_id); if (!row) throw new Error("Lesson not found"); Object.assign(row, { status: body.status, released_in: body.released_in }); return row; }
      case "/cli/org/template/learning": return { workspace: `team:${body.team_id}`, enabled: this.learning, can_change: true };
      case "/cli/org/template/learning/set": { this.learning = body.enabled; return { workspace: `team:${body.team_id}`, enabled: this.learning, can_change: true }; }
      case "/cli/org/template/learn/pass": { const part = this.passes.shift() ?? { template_id: body.template_id, read: 0, failed: 0, filed: [], refused: {}, remaining: 0 }; return part; }
      case "/cli/org/template/get": return { template_id: body.template_id, workspace: this.templateWorkspace, releases: Object.entries(this.releases).map(([digest, r]) => ({ version: r.manifest.version, digest, status: "canary" })) };
      case "/cli/images/upload-url": return "https://upload.test/snapshot";
      case "/cli/org/template/yank": case "/cli/org/template/retire": return { endpoint, ...body };
      case "/cli/org/template/publish": {
        if (body.dry_run) return { action: "created", template_id: body.manifest.id, version: body.manifest.version, class: "structure", dry_run: true };
        this.releases[body.digest] = { manifest: body.manifest, storage_url: body.storage_id ? `https://blob.test/${body.storage_id}` : null };
        return { action: "created", template_id: body.manifest.id, latest: { version: body.manifest.version, digest: body.digest }, class: "structure", digest: body.digest, as_codecast: !!body.as_codecast, team_id: body.team_id, storage_id: body.storage_id, changelog: body.changelog };
      }
      case "/cli/org/template/release": { const r = this.releases[body.digest]; if (!r) throw new Error("Release not published"); return { template_id: body.template_id, version: body.version, digest: body.digest, ...r }; }
      case "/cli/org/template/instances": return this.instances;
      case "/cli/org/template/catalog": return [{ template_id: "growth", team_id: body.team_id }];
      case "/cli/work/list": return { tasks: this.work.filter((t) => !body.label || (t.labels ?? []).includes(body.label)) };
      case "/cli/work/create": {
        const existing = this.work.find((t) => t.client_key === body.client_key);
        if (existing) return existing;
        const row = { ...body, _id: `work-${this.work.length + 1}`, short_id: `ct-${this.work.length + 1}` }; this.work.push(row); return row;
      }
      default: throw new Error(`Unexpected API: ${endpoint}`);
    }
  }
  approve(index = 0, by = "user") { Object.assign(this.decisions[0], { status: "answered", answer_index: index, answered_by: { kind: by } }); }
  writes() { return this.calls.filter((c) => /\/(create|decide|apply-decision|provision|pause|update)$/.test(c.endpoint)); }
}
export function fixture(m = manifest()) {
  const dir = tmp();
  const root = folder(m);
  const server = new Server(dir);
  const options: TemplateOptions = { dir, project: "project-1", team: "team-1", session: "session-1" };
  const install = () => installTemplate(server.deps, root, "product", options);
  const reconcile = () => reconcileTemplate(server.deps, "product", options);
  return { dir, root, server, options, install, reconcile };
}
export async function ready() { const f = fixture(); await f.install(); f.server.approve(); await f.reconcile(); return f; }
/** Removes every folder `tmp` made; each test file calls it after each test. */
export function removeTmpDirs(): void {
  const writable = (dir: string) => {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) writable(path.join(dir, entry.name));
  };
  for (const dir of dirs.splice(0)) { writable(dir); fs.rmSync(dir, { recursive: true, force: true }); }
}
