import { defaultTrustFor } from "@codecast/shared/contracts/roleAutonomy";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyProposalChanges, extractOrgProposal } from "@codecast/shared/contracts/orgProposal";
import { withTemplateLoader } from "@codecast/shared/contracts/orgTemplateManifest";
import { atomicJson, canonicalDirectory, readArtifact, substitute, validateTemplate, type OrgTemplate } from "./orgTemplateArtifact";
import { diffTemplate, draftRoot, editTemplate, listTools, releaseDraft, runTool } from "./orgTemplateTools";
import { bindTemplate, catalogTemplates, cutoverTemplate, evidenceTemplate, installTemplate, loaderPrompt, lessonTemplate, listLessons, publishTemplate, publishTemplates, reportTemplate, retireTemplate, yankRelease, setLessonStatus, setupTemplate, templateLearning, readReceipt, receiptPath, reconcileTemplate, templateInstructions, templateStatus, upgradeTemplate, type TemplateOptions } from "./orgTemplateRun";
import { learnPass } from "./orgTemplateLearn";
import type { OrgInitDeps } from "./orgInit";

const dirs: string[] = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "org-template-")); dirs.push(dir); return canonicalDirectory(dir); };
afterEach(() => {
  const writable = (dir: string) => {
    fs.chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) writable(path.join(dir, entry.name));
  };
  for (const dir of dirs.splice(0)) { writable(dir); fs.rmSync(dir, { recursive: true, force: true }); }
});
const manifest = (): OrgTemplate => ({ schemaVersion: 1, id: "growth", version: "1.2.0", name: "CMO", description: "One project CMO", role: { name: "CMO", handle: "{{instance}}-cmo", charter: "org/charter.md", caps: { hands_per_day: 4, wakes_per_day: 12, tokens_per_day: 200000 } }, routines: [{ id: "weekly", title: "CMO portfolio review", every: "7d", prompt: "org/weekly.md" }, { id: "ads", title: "Ads monitoring", every: "1d", prompt: "org/ads.md" }] });
function folder(m = manifest()): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, "org"));
  fs.writeFileSync(path.join(root, "org-template.json"), JSON.stringify(m));
  fs.writeFileSync(path.join(root, "org/charter.md"), "Own {{project.name}} only. Read {{instance.file}}.");
  for (const r of m.routines) fs.writeFileSync(path.join(root, r.prompt), `Run ${r.id} for {{instance}} in {{project.dir}}. Read {{template.root}}.`);
  return root;
}
class Server {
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
function fixture(m = manifest()) {
  const dir = tmp();
  const root = folder(m);
  const server = new Server(dir);
  const options: TemplateOptions = { dir, project: "project-1", team: "team-1", session: "session-1" };
  const install = () => installTemplate(server.deps, root, "product", options);
  const reconcile = () => reconcileTemplate(server.deps, "product", options);
  return { dir, root, server, options, install, reconcile };
}
async function ready() { const f = fixture(); await f.install(); f.server.approve(); await f.reconcile(); return f; }

describe("folder validation and pinning", () => {
  test("strict schema, unique routines, paths and tokens", () => {
    expect(() => validateTemplate({ ...manifest(), hooks: {} })).toThrow("unknown fields");
    const m = manifest(); m.routines.push(m.routines[0]); expect(() => validateTemplate(m)).toThrow("duplicate");
    for (const file of ["../escape", "/etc/passwd", "org/../secret", "org\\file"]) { const m = manifest(); m.role.charter = file; expect(() => validateTemplate(m)).toThrow("Unsafe artifact path"); }
    expect(() => substitute("{{unknown}}", {})).toThrow("Unknown template token");
    expect(() => substitute("{{instance", {})).toThrow("Malformed");
    expect(substitute("{{instance}}", { instance: "$(touch bad)" })).toBe("$(touch bad)");
  });
  test("normal macOS temp root works, in-artifact symlink escapes fail", () => {
    const root = folder();
    expect(readArtifact(root).manifest.id).toBe("growth");
    fs.symlinkSync(tmp(), path.join(root, "escape"));
    expect(() => readArtifact(root)).toThrow("Symlink refused");
  });
  test("snapshot preserves executable scripts and older version content stays pinned", async () => {
    const f = fixture(); fs.writeFileSync(path.join(f.root, "script.sh"), "exit 0\n", { mode: 0o755 });
    const receipt = await f.install(); expect(fs.statSync(path.join(receipt.template.root, "script.sh")).mode & 0o111).toBe(0o111);
    f.server.approve(); await f.reconcile(); const m = manifest(); m.version = "1.3.0";
    await upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true });
    fs.writeFileSync(path.join(f.root, "script.sh"), "exit 1\n");
    await expect(upgradeTemplate(f.server.deps, "product", f.root, f.options)).rejects.toThrow("already pinned with different content");
  });
  test("snapshot excludes mutable registry and git metadata, rejects instance state", async () => {
    const f = fixture(); fs.writeFileSync(path.join(f.root, "INSTANCES.toml"), "customer=secret");
    fs.mkdirSync(path.join(f.root, ".git")); fs.writeFileSync(path.join(f.root, ".git/config"), "private");
    const receipt = await f.install();
    expect(fs.existsSync(path.join(receipt.template.root, "INSTANCES.toml"))).toBe(false);
    fs.writeFileSync(path.join(f.root, "INSTANCES.toml"), "changed");
    expect(readArtifact(f.root).hash).toBe(receipt.template.hash);
    fs.mkdirSync(path.join(f.root, ".codecast")); expect(() => readArtifact(f.root)).toThrow("Mutable state");
  });
  test("source edits do not alter frozen copy; corrupt snapshot fails all runtime reads", async () => {
    const f = await ready(); const receipt = readReceipt(f.dir, "product");
    fs.writeFileSync(path.join(f.root, "org/weekly.md"), "new source");
    expect(readArtifact(receipt.template.root).hash).toBe(receipt.template.hash);
    await expect(f.install()).rejects.toThrow("explicit upgrade");
    const file = path.join(receipt.template.root, "org/weekly.md"); fs.chmodSync(file, 0o644); fs.writeFileSync(file, "corruption");
    await expect(templateInstructions(f.server.deps, "product", "charter", f.options)).rejects.toThrow("failed verification");
    await expect(f.reconcile()).rejects.toThrow("failed verification");
  });
  test("receipt release cannot redirect to an arbitrary or symlinked path", async () => {
    const f = fixture(); const receipt = await f.install(); receipt.template.root = f.root; atomicJson(receiptPath(f.dir, "product"), receipt);
    expect(() => readReceipt(f.dir, "product")).toThrow("outside its pinned");
    const other = fixture(); const r = await other.install(); const real = r.template.root + "-moved"; fs.chmodSync(r.template.root, 0o755); fs.renameSync(r.template.root, real); fs.symlinkSync(real, r.template.root);
    await expect(other.reconcile()).rejects.toThrow("Symlink refused");
  });
});

describe("proposal and lifecycle fake API", () => {
  test("install dry-run verifies project and adoption without any writes", async () => {
    const f = fixture();
    const r = await installTemplate(f.server.deps, f.root, "product", { ...f.options, dryRun: true });
    expect(r.proposal.scope?.projects).toEqual(["pr-1"]); expect(fs.existsSync(path.join(f.dir, ".codecast"))).toBe(false); expect(f.server.writes()).toHaveLength(0);
    await expect(installTemplate(f.server.deps, f.root, "product", { ...f.options, team: "wrong", dryRun: true })).rejects.toThrow("outside the selected workspace");
  });
  test("killed process lock and server-success receipt recover without duplication", async () => {
    const f = fixture(); f.server.failAfter = "/cli/stack/create"; await expect(f.install()).rejects.toThrow("after server success");
    const child = Bun.spawn([process.execPath, "-e", 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ pid: process.pid, at: Date.now() })); process.stdout.write("ready"); setInterval(() => {}, 1000)', receiptPath(f.dir, "product") + ".lock"], { stdout: "pipe", stderr: "pipe" });
    const reader = child.stdout.getReader(); await reader.read(); child.kill("SIGKILL"); await child.exited;
    await f.install(); expect(f.server.stacks).toHaveLength(1); expect(f.server.decisions).toHaveLength(1);
  });
  test("fresh install only proposes one CMO; reruns preserve one stack and role", async () => {
    const f = fixture(); const receipt = await f.install(); await f.install();
    expect(f.server.stacks).toHaveLength(1); expect(f.server.decisions).toHaveLength(1); expect(f.server.roles).toHaveLength(0); expect(f.server.triggers).toHaveLength(0);
    expect(receipt.proposal.scope).toEqual({ projects: ["pr-1"], plans: [] });
    expect(f.server.decisions[0].options.map((o: any) => o.label)).toEqual(["Create as proposed", "Create with changes", "Skip"]);
    f.server.approve(); await f.reconcile(); await f.reconcile();
    expect(f.server.roles).toHaveLength(1); expect(f.server.triggers).toHaveLength(2);
    expect(f.server.calls.find((c) => c.endpoint === "/cli/org/apply-decision")?.body.provision).toBe(false);
    expect(f.server.calls.find((c) => c.endpoint === "/cli/role/provision")?.body.project_path).toBe(f.dir);
    // Created paused, then turned on because each is ready: the first run one cadence out, never at once.
    for (const t of f.server.triggers) { expect(t.status).toBe("scheduled"); expect(t.precheck).toBeUndefined(); expect(t.run_at).toBeGreaterThan(Date.now() + t.interval_ms - 60_000); expect(t.originating_conversation_id).toBe("standing-1"); expect(t.run_count).toBe(0); }
    expect(f.server.calls.filter((c) => c.endpoint === "/cli/tasks/pause")).toHaveLength(0);
    expect(f.server.calls.filter((c) => c.endpoint === "/cli/org/template/activate")).toHaveLength(2);
  });
  test("unanswered, rejected, advisory and delegated answers cannot create roles", async () => {
    const f = fixture(); await f.install(); await f.reconcile(); expect(f.server.roles).toHaveLength(0);
    f.server.approve(0, "role"); await expect(f.reconcile()).rejects.toThrow("answered by a person");
    f.server.approve(); f.server.decisions[0].blocking = false; await expect(f.reconcile()).rejects.toThrow("blocking decision");
    f.server.decisions[0].blocking = true; f.server.approve(2); expect((await f.reconcile()).phase).toBe("declined"); expect(f.server.roles).toHaveLength(0);
  });
  test("a hire starts work on its own unless the person turns that off on the card", async () => {
    const on = fixture(); await on.install(); on.server.approve(); await on.reconcile();
    expect(on.server.roles[0].trust).toBe("direct");
    const off = fixture(); await off.install(); off.server.approve(1); off.server.decisions[0].answer_text = '{"trust":"understand"}'; await off.reconcile();
    expect(off.server.roles[0].trust).toBe("understand");
  });
  test("a backend that drops the approved switch is refused instead of hiring a role nobody approved", async () => {
    const f = fixture(); await f.install(); f.server.dropsTrust = true; f.server.approve(1); f.server.decisions[0].answer_text = '{"trust":"understand"}';
    await expect(f.reconcile()).rejects.toThrow("differs from what was approved");
  });
  test("changed scope, changed proposal and a changed proposal stop before apply", async () => {
    const f = fixture(); await f.install(); f.server.approve(1);
    f.server.decisions[0].answer_text = '{"scope":{"projects":[]}}'; await expect(f.reconcile()).rejects.toThrow("Approved scope does not include the instance project");
    f.server.decisions[0].answer_text = ''; f.server.decisions[0].context_md = f.server.decisions[0].context_md.replace('"handle": "product-cmo"', '"handle": "other"');
    await expect(f.reconcile()).rejects.toThrow("Proposal changed"); expect(f.server.roles).toHaveLength(0);
  });
  for (const endpoint of ["/cli/stack/create", "/cli/decide", "/cli/org/apply-decision", "/cli/role/provision", "/cli/tasks/create", "/cli/tasks/pause"]) {
    test(`recovers server success before receipt update: ${endpoint}`, async () => {
      const f = fixture();
      if (["/cli/stack/create", "/cli/decide"].includes(endpoint)) { f.server.failAfter = endpoint; await expect(f.install()).rejects.toThrow("after server success"); await f.install(); }
      else { await f.install(); f.server.approve(); if (endpoint === "/cli/tasks/pause") f.server.honorsPausedCreate = false; f.server.failAfter = endpoint; await expect(f.reconcile()).rejects.toThrow("after server success"); await f.reconcile(); }
      expect(f.server.stacks).toHaveLength(1); expect(f.server.decisions).toHaveLength(1); expect(f.server.roles.length).toBeLessThanOrEqual(1); expect(f.server.triggers.length).toBeLessThanOrEqual(2);
      expect(f.server.calls.filter((c) => c.endpoint === endpoint).length).toBe(endpoint === "/cli/org/apply-decision" ? 2 : endpoint === "/cli/tasks/create" || endpoint === "/cli/tasks/pause" ? 2 : 1);
    });
  }
  test("dead holder lock is recovered, live holder is never stolen", async () => {
    const f = fixture(); await f.install();
    const lock = receiptPath(f.dir, "product") + ".lock";
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999999, at: Date.now() }));
    await f.install(); expect(f.server.stacks).toHaveLength(1);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1 }));
    await expect(f.install()).rejects.toThrow("another `cast org template`"); expect(fs.existsSync(lock)).toBe(true); fs.unlinkSync(lock);
  });
  test("unknown create outcome stops rather than retrying blindly", async () => {
    const f = fixture(); f.server.failBefore = "/cli/stack/create";
    await expect(f.install()).rejects.toThrow("before request");
    await expect(f.install()).rejects.toThrow("outcome unknown"); expect(f.server.stacks).toHaveLength(0);
  });
  test("wrong project, workspace and missing explicit workspace fail before writes", async () => {
    for (const patch of [{ project: "missing" }, { team: "team-2" }, { team: undefined }, { team: "team-1", personal: true }]) {
      const f = fixture(); await expect(installTemplate(f.server.deps, f.root, "product", { ...f.options, ...patch })).rejects.toThrow(); expect(f.server.writes()).toHaveLength(0);
    }
    const f = fixture(); await f.install(); const writes = f.server.writes().length; await expect(reconcileTemplate(f.server.deps, "product", { ...f.options, team: "team-2" })).rejects.toThrow("Workspace"); expect(f.server.writes()).toHaveLength(writes);
  });
  test("one project on two hosts uses the approved local directory, never global metadata", async () => {
    const f = fixture(); f.server.project.project_path = "/Users/another-person/dev/product";
    const preview = await installTemplate(f.server.deps, f.root, "product", { ...f.options, dryRun: true });
    expect(preview.project.dir).toBe(f.dir); expect(preview.warnings?.[0]).toContain("another-person"); expect(f.server.writes()).toHaveLength(0);
    await f.install(); expect(f.server.decisions[0].context_md).toContain(f.dir); expect(f.server.decisions[0].context_md).toContain("another-person");
    f.server.approve(); await f.reconcile(); expect(f.server.calls.find((c) => c.endpoint === "/cli/role/provision")?.body.project_path).toBe(f.dir);
    f.server.project.project_path = "/home/third-person/product";
    const status = await templateStatus(f.server.deps, "product", f.options);
    expect(status.project.dir).toBe(f.dir); expect(status.warnings.join(" ")).toContain("changed since approval");
    const repeat = await installTemplate(f.server.deps, f.root, "product", { ...f.options, dryRun: true }); expect(repeat.warnings?.join(" ")).toContain("changed since approval");
    await f.reconcile(); expect(readReceipt(f.dir, "product").project.dir).toBe(f.dir);
    await expect(reconcileTemplate(f.server.deps, "product", { ...f.options, dir: tmp() })).rejects.toThrow();
    f.server.project.workspace = "team:other"; await expect(f.reconcile()).rejects.toThrow("outside the selected workspace");
  });
  test("personal workspace is explicitly pinned regardless of active team", async () => {
    const f = fixture(); f.server.project.workspace = "user:user-1"; f.options.team = undefined; f.options.personal = true;
    const r = await f.install(); expect(r.workspace.kind).toBe("user"); expect(f.server.stacks[0].team_id).toBeUndefined();
    expect(f.server.calls.find((c) => c.endpoint === "/cli/stack/create")?.body.session_id).toBeUndefined();
  });
  test("wrong standing path, scope drift and failed pause prevent ready", async () => {
    const f = fixture(); await f.install(); f.server.approve(); f.server.standingPath = tmp();
    await expect(f.reconcile()).rejects.toThrow("pinned project directory"); expect(f.server.triggers).toHaveLength(0);
    // A standing session on another machine names a folder that does not exist here: the same refusal, not a crash.
    f.server.standingPath = "/home/ubuntu/src/product";
    await expect(f.reconcile()).rejects.toThrow("run this on the machine that holds its folder");
    f.server.standingPath = f.dir; f.server.pauseWorks = false; f.server.honorsPausedCreate = false;
    await expect(f.reconcile()).rejects.toThrow("Pause verification failed"); expect(readReceipt(f.dir, "product").phase).toBe("provisioning"); expect(f.server.calls.filter((c) => c.endpoint === "/cli/tasks/pause")).toHaveLength(1);
    f.server.pauseWorks = true; f.server.honorsPausedCreate = true; await f.reconcile();
    const own = f.server.roles[0].scope.project_ids[0];
    f.server.roles[0].scope.project_ids = [own, "pj-report-lead"]; await f.reconcile();
    f.server.roles[0].scope.project_ids = [];
    await expect(f.reconcile()).rejects.toThrow("include the instance project");
  });
  test("human charter changes are applied once and never overwritten", async () => {
    const f = fixture(); await f.install(); f.server.approve(1); f.server.decisions[0].answer_text = '{"charter":"Only report, never buy", "handle":"approved-cmo"}';
    await f.reconcile(); expect(f.server.roles[0].charter).toBe("Only report, never buy"); expect(readReceipt(f.dir, "product").role?.handle).toBe("approved-cmo");
    f.server.roles[0].charter = "Later human charter"; await f.reconcile(); expect(f.server.roles[0].charter).toBe("Later human charter");
  });
  test("a routine a person paused stays paused through status and refuses execution; instructions read only", async () => {
    const f = await ready(); f.server.triggers[0].status = "paused"; const count = f.server.calls.length;
    await templateStatus(f.server.deps, "product", f.options);
    expect(f.server.triggers[0].status).toBe("paused");
    await expect(templateInstructions(f.server.deps, "product", "weekly", f.options)).rejects.toThrow("paused or gated");
    f.server.triggers[0].status = "scheduled";
    expect(await templateInstructions(f.server.deps, "product", "weekly", f.options)).toContain("growth@1.2.0");
    expect(f.server.calls.slice(count).filter((c) => !["/cli/org/tree", "/cli/projects/get", "/cli/sessions", "/cli/tasks/list"].includes(c.endpoint))).toEqual([]);
  });
  test("a routine that becomes ready turns on at the next status; one behind a person's precheck stays paused", async () => {
    // Both as created and never turned on, while the role is paused: nothing turns on.
    const f = await ready();
    for (const t of f.server.triggers) { t.status = "paused"; t.run_at = undefined; }
    f.server.roles[0].status = "paused";
    await templateStatus(f.server.deps, "product", f.options);
    expect(f.server.triggers.map((t) => t.status)).toEqual(["paused", "paused"]);
    f.server.roles[0].status = "active"; f.server.triggers[1].precheck = "test -f ready.txt";
    await templateStatus(f.server.deps, "product", f.options);
    expect(f.server.triggers.map((t) => t.status)).toEqual(["scheduled", "paused"]);
    expect(f.server.triggers[1].precheck).toBe("test -f ready.txt");
  });
  test("activation guidance preserves a custom human precheck", async () => {
    const f = await ready(); f.server.triggers[0].status = "paused"; f.server.triggers[0].precheck = "test -f ready.txt";
    const status = await templateStatus(f.server.deps, "product", f.options);
    expect(status.routines.weekly.gated).toBe(true); expect(status.routines.weekly.activation.commands).toEqual([]);
    expect(f.server.triggers[0].precheck).toBe("test -f ready.txt");
  });
});

// A template that owns a project's line (line-profile.md LP7): the person
// approves the line and the cards cap in the proposal, and reconcile checks
// the role it created runs exactly those.
describe("a role that owns a line", () => {
  const lineManifest = (): OrgTemplate => { const m = manifest(); m.schemaVersion = 2; m.role.line = "line"; m.role.caps = { ...m.role.caps, cards: 4 }; return m; };
  test("install proposes the line and cards cap; reconcile sets them on the role", async () => {
    const f = fixture(lineManifest()); await f.install();
    expect(readReceipt(f.dir, "product").proposal).toMatchObject({ line: "line", caps: { cards: 4 } });
    expect(extractOrgProposal(f.server.decisions[0].context_md)).toMatchObject({ line: "line", caps: { cards: 4 } });
    f.server.approve(); const receipt = await f.reconcile();
    expect(receipt.phase).toBe("ready");
    expect(f.server.roles[0]).toMatchObject({ line_workflow_slug: "line", caps: { hands_per_day: 4, cards: 4 } });
  });
  test("a person's changed cap is what reconcile holds the role to", async () => {
    const f = fixture(lineManifest()); await f.install();
    f.server.approve(1); f.server.decisions[0].answer_text = '{"caps":{"cards":2}}';
    expect((await f.reconcile()).phase).toBe("ready");
    expect(f.server.roles[0].caps.cards).toBe(2);
  });
  test("a role created without the approved line stops before provisioning", async () => {
    const f = fixture(lineManifest()); await f.install(); f.server.dropsLine = true; f.server.approve();
    await expect(f.reconcile()).rejects.toThrow("approved line line");
    expect(f.server.calls.some((c) => c.endpoint === "/cli/role/provision")).toBe(false);
  });
  test("a template without caps validates and hires a role with no daily limits", async () => {
    const m = manifest(); delete m.role.caps;
    expect(validateTemplate(m).role.caps).toBeUndefined();
    const f = fixture(m); await f.install();
    expect("caps" in readReceipt(f.dir, "product").proposal).toBe(false);
    f.server.approve(); expect((await f.reconcile()).phase).toBe("ready");
    expect(f.server.roles[0].caps).toBeUndefined();
  });
  test("a template without a line proposes none", async () => {
    const f = fixture(); await f.install();
    expect("line" in readReceipt(f.dir, "product").proposal).toBe(false);
  });
  test("an upgrade cannot change the line", async () => {
    const f = fixture(lineManifest()); await f.install(); f.server.approve(); await f.reconcile();
    const m = lineManifest(); m.version = "1.3.0"; m.role.line = "feature";
    await expect(upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true })).rejects.toThrow("the line it runs");
  });
});

describe("upgrades and adoption", () => {
  test("content-only upgrade and recovery wait for a running managed routine", async () => {
    const f = await ready(); const original = readReceipt(f.dir, "product"); const m = manifest(); m.version = "1.3.0"; const next = folder(m);
    fs.writeFileSync(path.join(next, "org/weekly.md"), "New instructions"); f.server.triggers[0].status = "running";
    await expect(upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true })).rejects.toThrow("must finish");
    expect(readReceipt(f.dir, "product").template.hash).toBe(original.template.hash); expect(readReceipt(f.dir, "product").upgrade).toBeUndefined();
    f.server.triggers[0].status = "paused"; m.routines[0].every = "14d"; const changed = folder(m); f.server.failAfter = "/cli/tasks/update";
    await expect(upgradeTemplate(f.server.deps, "product", changed, { ...f.options, apply: true })).rejects.toThrow();
    f.server.triggers[1].status = "running";
    await expect(upgradeTemplate(f.server.deps, "product", changed, { ...f.options, apply: true })).rejects.toThrow("must finish");
    expect(readReceipt(f.dir, "product").phase).toBe("upgrading"); expect(readReceipt(f.dir, "product").template.hash).toBe(original.template.hash);
  });
  test("failed added routine leaves upgrading state and blocks runtime and reconcile", async () => {
    const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines.push({ id: "social", title: "Social", every: "3d", prompt: "org/social.md" });
    f.server.failBefore = "/cli/tasks/create";
    await expect(upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true })).rejects.toThrow("before request");
    const status = await templateStatus(f.server.deps, "product", f.options); expect(status.phase).toBe("upgrading"); expect(status.upgrade.from.version).toBe("1.2.0"); expect(status.upgrade.to.version).toBe("1.3.0");
    expect(status.routines.weekly.activation).toBeUndefined();
    await expect(templateInstructions(f.server.deps, "product", "weekly", f.options)).rejects.toThrow("pending");
    await expect(f.reconcile()).rejects.toThrow("upgrade is incomplete");
  });
  for (const direction of ["forward", "rollback"] as const) {
    test(`lost cadence response recovers ${direction} without calling its own write a human override`, async () => {
      const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines[0].every = "14d"; m.routines[1].every = "2d"; const next = folder(m);
      f.server.failAfter = "/cli/tasks/update";
      await expect(upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true })).rejects.toThrow("after server success");
      const pending = readReceipt(f.dir, "product"); expect(pending.phase).toBe("upgrading"); expect(pending.upgrade?.cadence.weekly.before).toBe(7 * 86400000); expect(f.server.triggers[0].interval_ms).toBe(14 * 86400000);
      const result = await upgradeTemplate(f.server.deps, "product", direction === "forward" ? next : f.root, { ...f.options, apply: true });
      expect(result.unchanged).toBeUndefined(); expect(result.recovery).toBe(direction); expect(result.receipt.phase).toBe("ready"); expect(result.receipt.upgrade).toBeUndefined();
      expect(f.server.triggers[0].interval_ms).toBe((direction === "forward" ? 14 : 7) * 86400000); expect(f.server.triggers[1].interval_ms).toBe((direction === "forward" ? 2 : 1) * 86400000);
      // Both were on before the upgrade: back on at the cadence the upgrade settled on.
      expect(f.server.triggers.every((r) => r.status === "scheduled")).toBe(true);
    });
  }
  test("interrupted rollback can retry without resuming or duplicating routines", async () => {
    const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines[0].every = "14d"; const next = folder(m);
    f.server.failAfter = "/cli/tasks/update"; await expect(upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true })).rejects.toThrow();
    f.server.failAfter = "/cli/tasks/update"; await expect(upgradeTemplate(f.server.deps, "product", f.root, { ...f.options, apply: true })).rejects.toThrow();
    expect(readReceipt(f.dir, "product").upgrade?.direction).toBe("rollback");
    await upgradeTemplate(f.server.deps, "product", f.root, { ...f.options, apply: true }); expect(f.server.triggers[0].interval_ms).toBe(7 * 86400000); expect(f.server.triggers).toHaveLength(2);
  });
  test("human drift during an interrupted upgrade is never overwritten by recovery", async () => {
    const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines[0].every = "14d"; const next = folder(m);
    f.server.failAfter = "/cli/tasks/update"; await expect(upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true })).rejects.toThrow();
    f.server.triggers[0].interval_ms = 3 * 86400000;
    for (const source of [next, f.root]) await expect(upgradeTemplate(f.server.deps, "product", source, { ...f.options, apply: true })).rejects.toThrow("outside this upgrade");
    expect(f.server.triggers[0].interval_ms).toBe(3 * 86400000); expect(readReceipt(f.dir, "product").phase).toBe("upgrading");
    const newer = manifest(); newer.version = "1.4.0"; await expect(upgradeTemplate(f.server.deps, "product", folder(newer), { ...f.options, apply: true })).rejects.toThrow("upgrade is incomplete");
  });
  test("rollback after added trigger server success retains and pauses its id", async () => {
    const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines.push({ id: "social", title: "Social", every: "3d", prompt: "org/social.md" });
    const next = folder(m);
    f.server.failAfter = "/cli/tasks/create"; await expect(upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true })).rejects.toThrow();
    const result = await upgradeTemplate(f.server.deps, "product", f.root, { ...f.options, apply: true });
    expect(result.receipt.template.version).toBe("1.2.0"); expect(result.receipt.routines.social.retired).toBe(true); expect(result.receipt.routines.social.triggerId).toBe(f.server.triggers[2]._id); expect(f.server.triggers[2].status).toBe("paused");
    expect(f.server.triggers[2].status).toBe("paused"); expect(f.server.triggers[2].run_at).toBeUndefined(); expect(result.receipt.routines.social.attempted).toBe(false);
    const forward = await upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true });
    expect(forward.receipt.routines.social.triggerId).toBe(result.receipt.routines.social.triggerId); expect(forward.receipt.routines.social.retired).toBe(false); expect(f.server.triggers).toHaveLength(3);
  });
  test("interrupted upgrade reruns finish the same new routine without duplicates", async () => {
    const f = await ready(); const m = manifest(); m.version = "1.3.0"; m.routines.push({ id: "social", title: "Social", every: "1d", prompt: "org/social.md" });
    const source = folder(m); f.server.failAfter = "/cli/tasks/create";
    await expect(upgradeTemplate(f.server.deps, "product", source, { ...f.options, apply: true })).rejects.toThrow("after server success");
    const r = await upgradeTemplate(f.server.deps, "product", source, { ...f.options, apply: true });
    expect(r.applied).toBe(true); expect(f.server.triggers).toHaveLength(3); expect(f.server.triggers[2].status).toBe("scheduled");
  });
  test("preview is read only; preserve ids, human charter, caps, grants and pauses", async () => {
    const f = await ready();
    const receipt: any = readReceipt(f.dir, "product"); receipt.grants = { ads: 0 }; saveReceipt(f.dir, receipt);
    f.server.roles[0].charter = "Human charter"; f.server.roles[0].trust = "propose";
    f.server.triggers[0].status = "scheduled"; f.server.triggers[0].precheck = undefined;
    const m = manifest(); m.version = "1.3.0"; m.routines = [m.routines[0], { id: "social", title: "Social", every: "3d", prompt: "org/social.md" }];
    const next = folder(m); const originalWrites = f.server.writes().length;
    const preview = await upgradeTemplate(f.server.deps, "product", next, f.options);
    expect(preview.added).toEqual(["social"]); expect(preview.removed).toEqual(["ads"]); expect(f.server.writes()).toHaveLength(originalWrites);
    const applied = await upgradeTemplate(f.server.deps, "product", next, { ...f.options, apply: true });
    expect(applied.receipt.role).toEqual(receipt.role); expect(applied.receipt.grants).toEqual({ ads: 0 }); expect(f.server.roles[0].charter).toBe("Human charter"); expect(f.server.roles[0].trust).toBe("propose");
    expect(f.server.triggers[0].status).toBe("scheduled"); expect(f.server.triggers[1].status).toBe("paused"); expect(f.server.triggers[2].status).toBe("scheduled");
    expect(applied.receipt.routines.ads.retired).toBe(true);
    await expect(templateInstructions(f.server.deps, "product", "ads", f.options)).rejects.toThrow("retired");
  });
  test("a same-version changed digest is refused; new default caps upgrade without touching the live role's", async () => {
    const f = await ready(); fs.writeFileSync(path.join(f.root, "org/weekly.md"), "changed");
    await expect(upgradeTemplate(f.server.deps, "product", f.root, { ...f.options, apply: true })).rejects.toThrow("Same-version");
    const caps = structuredClone(f.server.roles[0].caps);
    const m = manifest(); m.version = "1.3.0"; delete m.role.caps;
    await upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true });
    expect(f.server.roles[0].caps).toEqual(caps);
    m.version = "1.4.0"; m.role.handle = "{{instance}}-growth";
    await expect(upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true })).rejects.toThrow("identity");
  });
  test("explicit adoption never duplicates or rewrites existing channel triggers", async () => {
    const f = fixture(); const external = { _id: "external-1", short_id: "tr-462", project_path: f.dir, originating_conversation_id: "old-standing-session", status: "scheduled", prompt: "existing channel", interval_ms: 3 * 86400000 };
    f.server.triggers.push(structuredClone(external)); f.options.adopt = ["ads=tr-462"];
    await f.install(); f.server.approve(); await f.reconcile();
    expect(f.server.triggers.filter((t) => t._id === "external-1")).toEqual([external]); expect(f.server.triggers).toHaveLength(2);
    const m = manifest(); m.version = "1.3.0"; m.routines[1].every = "2d";
    const result = await upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true });
    expect(result.receipt.routines.ads.actualIntervalMs).toBe(3 * 86400000); expect(f.server.triggers[0]).toEqual(external);
    expect(result.cadenceOverrides).toContainEqual({ id: "ads", interval_ms: 3 * 86400000, external: true });
  });
  test("adoption requires exact known trigger and matching directory", async () => {
    const f = fixture(); f.server.triggers.push({ _id: "external", short_id: "tr-10", project_path: tmp() });
    await expect(installTemplate(f.server.deps, f.root, "product", { ...f.options, adopt: ["ads=tr-10"] })).rejects.toThrow("different project");
    expect(f.server.stacks).toHaveLength(0); expect(f.server.triggers).toHaveLength(1);
  });
  test("live cadence override survives manifest change; unchanged managed cadence is updated paused", async () => {
    const f = await ready(); f.server.triggers[1].interval_ms = 3 * 86400000;
    const m = manifest(); m.version = "1.3.0"; m.routines[0].every = "2w"; m.routines[1].every = "2d";
    const result = await upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true });
    expect(f.server.triggers[0].interval_ms).toBe(14 * 86400000); expect(f.server.triggers[0].status).toBe("scheduled");
    expect(f.server.triggers[1].interval_ms).toBe(3 * 86400000); expect(result.cadenceOverrides[0].id).toBe("ads");
  });
  test("removed external routine is recorded retired without changing its server object", async () => {
    const f = fixture(); const external = { _id: "external", short_id: "tr-10", project_path: f.dir, status: "scheduled", interval_ms: 86400000 };
    f.server.triggers.push({ ...external }); f.options.adopt = ["ads=tr-10"]; await f.install(); f.server.approve(); await f.reconcile();
    const m = manifest(); m.version = "1.3.0"; m.routines = [m.routines[0]];
    await upgradeTemplate(f.server.deps, "product", folder(m), { ...f.options, apply: true }); expect(f.server.triggers[0]).toEqual(external);
  });
});
function saveReceipt(dir: string, receipt: any) { atomicJson(receiptPath(dir, receipt.instance), receipt); }

// Cutover (org-hire.md H3): an adopted trigger handed to the template's own
// routine, at the cadence it runs at now, with the old one paused and kept.
describe("cutover", () => {
  const DAY = 86400000;
  async function adopted(status = "scheduled") {
    const f = fixture();
    // A channel trigger from before the template, adopted as its ads routine.
    f.server.triggers.push({ _id: "external-1", short_id: "tr-462", project_path: f.dir, originating_conversation_id: "old-standing-session", status, prompt: "existing channel", schedule_type: "recurring", interval_ms: 3 * DAY, run_count: 40, run_at: Date.now() + DAY });
    f.options.adopt = ["ads=tr-462"];
    await f.install(); f.server.approve(); await f.reconcile(); await bindTemplate(f.server.deps, "product", f.options);
    return f;
  }
  const live = (f: Awaited<ReturnType<typeof adopted>>) => f.server.triggers.filter((t) => ["scheduled", "running"].includes(t.status));
  test("creates the managed routine at the adopted trigger's live cadence, pauses and keeps the adopted one, turns the new one on, and rewrites receipt and server row", async () => {
    const f = await adopted();
    expect(f.server.instances[0].routines.ads).toMatchObject({ triggerId: "external-1", external: true });
    // A person moved the adopted trigger's cadence after adoption: the cutover carries the live one.
    f.server.triggers[0].interval_ms = 5 * DAY;
    const result = await cutoverTemplate(f.server.deps, "product", [], f.options);
    const receipt = readReceipt(f.dir, "product");
    const made = f.server.triggers.find((t) => t.context_summary === `org-template:${receipt.key}:ads`);
    expect(structuredClone(made)).toMatchObject({ prompt: expect.stringContaining("cast org template instructions 'product' 'ads'"), originating_conversation_id: "standing-1", project_path: f.dir, schedule_type: "recurring", interval_ms: 5 * DAY, status: "scheduled", run_count: 0 });
    expect(made.run_at).toBeGreaterThan(Date.now() + 5 * DAY - 60_000);
    expect(f.server.triggers.find((t) => t._id === "external-1")).toMatchObject({ status: "paused", interval_ms: 5 * DAY, prompt: "existing channel" });
    expect(result.cutover).toEqual({ ads: { from: "external-1", to: made._id, intervalMs: 5 * DAY, on: true } });
    expect(receipt.routines.ads).toEqual({ every: "1d", triggerId: made._id, paused: false, actualIntervalMs: 5 * DAY });
    expect(receipt.retiredByCutover).toEqual({ ads: "external-1" });
    expect(receipt.cutover).toBeUndefined();
    expect(f.server.instances[0].routines.ads).toEqual({ triggerId: made._id });
    // One live trigger per routine, and the managed routine's own loader runs it.
    expect(live(f).map((t) => t.context_summary)).toEqual([`org-template:${receipt.key}:weekly`, `org-template:${receipt.key}:ads`]);
    expect(await templateInstructions(f.server.deps, "product", "ads", f.options)).toContain("Run ads for product");
    // A rerun changes nothing; naming it again says it is already done.
    const writes = f.server.writes().length;
    expect((await cutoverTemplate(f.server.deps, "product", [], f.options)).cutover).toEqual({});
    expect((await cutoverTemplate(f.server.deps, "product", ["ads"], f.options)).skipped).toEqual(["ads"]);
    expect(f.server.writes()).toHaveLength(writes); expect(f.server.triggers).toHaveLength(3);
    // The adopted trigger resumed by hand is paused again at the next status: the routine never runs twice.
    f.server.triggers[0].status = "scheduled";
    await templateStatus(f.server.deps, "product", f.options);
    expect(f.server.triggers[0].status).toBe("paused");
  });
  for (const endpoint of ["/cli/tasks/create", "/cli/tasks/pause", "/cli/org/template/instance", "/cli/org/template/activate"]) {
    test(`a rerun after an interruption at ${endpoint} finishes the same cutover without a second routine`, async () => {
      const f = await adopted(); f.server.triggers[0].interval_ms = 4 * DAY;
      f.server.failAfter = endpoint;
      await expect(cutoverTemplate(f.server.deps, "product", ["ads"], f.options)).rejects.toThrow("after server success");
      // Never two live triggers, even mid-cutover.
      const key = readReceipt(f.dir, "product").key;
      const forAds = () => f.server.triggers.filter((t) => t._id === "external-1" || t.context_summary === `org-template:${key}:ads`);
      expect(forAds().filter((t) => ["scheduled", "running"].includes(t.status)).length).toBeLessThanOrEqual(1);
      // A person changes the adopted cadence again before the rerun: the journal keeps the one the cutover began with.
      f.server.triggers[0].interval_ms = 9 * DAY;
      const result = await cutoverTemplate(f.server.deps, "product", ["ads"], f.options);
      expect(forAds()).toHaveLength(2);
      const made = forAds().find((t) => t._id !== "external-1")!;
      expect(made).toMatchObject({ interval_ms: 4 * DAY, status: "scheduled" });
      expect(f.server.triggers.find((t) => t._id === "external-1")!.status).toBe("paused");
      // Interrupted only at its last step (turning the new routine on), the cutover itself had finished: the rerun names it done.
      if (endpoint === "/cli/org/template/activate") expect(result).toMatchObject({ cutover: {}, skipped: ["ads"] });
      else expect(result.cutover.ads).toEqual({ from: "external-1", to: made._id, intervalMs: 4 * DAY, on: true });
      expect(readReceipt(f.dir, "product").cutover).toBeUndefined();
      expect(f.server.instances[0].routines.ads).toEqual({ triggerId: made._id });
      expect(f.server.calls.filter((c) => c.endpoint === "/cli/tasks/create")).toHaveLength(2);
    });
  }
  test("an adopted trigger that was paused hands over a paused routine that stays paused for a person", async () => {
    const f = await adopted("paused");
    await cutoverTemplate(f.server.deps, "product", ["ads"], f.options);
    const receipt = readReceipt(f.dir, "product");
    const made = f.server.triggers.find((t) => t.context_summary === `org-template:${receipt.key}:ads`);
    expect(made.status).toBe("paused"); expect(receipt.routines.ads.held).toBe(true);
    await templateStatus(f.server.deps, "product", f.options); await bindTemplate(f.server.deps, "product", f.options);
    expect(made.status).toBe("paused");
  });
  test("refuses a routine that is not adopted, an unknown one, and an instance that is not ready", async () => {
    const f = await adopted();
    await expect(cutoverTemplate(f.server.deps, "product", ["weekly"], f.options)).rejects.toThrow("not adopted");
    await expect(cutoverTemplate(f.server.deps, "product", ["nope"], f.options)).rejects.toThrow("Not a routine");
    const fresh = fixture(); await fresh.install();
    await expect(cutoverTemplate(fresh.server.deps, "product", [], fresh.options)).rejects.toThrow("ready instance");
    expect(f.server.triggers.find((t) => t._id === "external-1")!.status).toBe("scheduled");
  });
});


describe("manifest v2 hires", () => {
  test("answers substitute into the handle, charter, routine titles and instructions; secrets never enter the receipt", async () => {
    const m: any = { ...manifest(), schemaVersion: 2, version: "2.0.0", inputs: [
      { key: "product.slug", label: "Short name", kind: "string", required: true },
      { key: "budget.monthly_envelope_usd", label: "Envelope", kind: "money", required: true },
      { key: "accounts.ads", label: "Ads credentials", kind: "secret" },
      { key: "voice", label: "Voice", kind: "choice", choices: ["plain", "playful"], default: "plain" },
    ], authority: [{ id: "ads-spend", kind: "spend", label: "Paid search", limit: { usd_per_month: "{{input.budget.monthly_envelope_usd}}" }, requires: ["accounts.ads"] }] };
    m.role.handle = "{{input.product.slug}}-cmo";
    m.routines[1].title = "Ads for {{input.product.slug}}";
    m.routines[1].requires = { authority: ["ads-spend"] };
    const source = folder(m);
    fs.writeFileSync(path.join(source, "org/charter.md"), "Own {{project.name}} as {{input.product.slug}} within {{input.budget.monthly_envelope_usd}} a month, voice {{input.voice}}.");
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1", input: ["product.slug=acme", "budget.monthly_envelope_usd=300"] };
    await expect(installTemplate(server.deps, source, "acme-growth", { ...options, input: ["product.slug=acme"] })).rejects.toThrow(/Required input not answered/);
    await installTemplate(server.deps, source, "acme-growth", options);
    const receipt = readReceipt(server.dir, "acme-growth");
    expect(receipt.config).toEqual({ "product.slug": "acme", "budget.monthly_envelope_usd": "300", voice: "plain" });
    expect(receipt.proposal.handle).toBe("acme-cmo");
    expect(JSON.stringify(receipt)).not.toContain("accounts.ads");
    expect(server.decisions[0].context_md).toContain("Own Product as acme within 300 a month, voice plain.");
    server.approve();
    await reconcileTemplate(server.deps, "acme-growth", options);
    expect(server.triggers.map((t: any) => t.title)).toContain("Ads for acme");
    const text = await templateInstructions(server.deps, "acme-growth", "charter", options);
    expect(text).toContain("as acme within 300 a month, voice plain");
  });
  test("bind writes the instance file, binds secrets by hash only, and finds or creates ledgers by marker", async () => {
    const m: any = { ...manifest(), schemaVersion: 2, version: "2.0.0", instance_file: ".codecast/packs/growth.toml", inputs: [
      { key: "product.slug", label: "Short name", kind: "string", required: true },
      { key: "accounts.ads", label: "Ads credentials", kind: "secret" },
    ], ledgers: [{ id: "cmo", title: "CMO ledger for {{input.product.slug}}" }, { id: "ads", title: "Ads ledger" }] };
    const source = folder(m);
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1", input: ["product.slug=acme"] };
    await installTemplate(server.deps, source, "acme-growth", options);
    await expect(bindTemplate(server.deps, "acme-growth", options)).rejects.toThrow(/reconcile first/);
    server.approve();
    await reconcileTemplate(server.deps, "acme-growth", options);
    const secret = path.join(tmp(), "ads.json");
    fs.writeFileSync(secret, "{\"token\":\"never-copied\"}", { mode: 0o644 });
    await expect(bindTemplate(server.deps, "acme-growth", { ...options, secret: [`accounts.ads=${secret}`] })).rejects.toThrow(/chmod 600/);
    fs.chmodSync(secret, 0o600);
    await expect(bindTemplate(server.deps, "acme-growth", { ...options, secret: ["product.slug=" + secret] })).rejects.toThrow(/Not a secret input/);
    // An older ledger with the marker already exists in the project: adopted, not duplicated.
    server.work.push({ _id: "work-old", short_id: "ct-41", title: "Ads ledger (old)", labels: ["ledger", `org-template:${readReceipt(server.dir, "acme-growth").key}:ledger:ads`] });
    const bound = await bindTemplate(server.deps, "acme-growth", { ...options, secret: [`accounts.ads=${secret}`] });
    expect(bound.ledgers).toEqual({ cmo: { taskId: "work-2", shortId: "ct-2" }, ads: { taskId: "work-old", shortId: "ct-41" } });
    expect(server.work.find((t) => t.short_id === "ct-2")).toMatchObject({ title: "CMO ledger for acme", task_type: "chore", project_id: "project-1" });
    expect(bound.bindings!["accounts.ads"]).toMatchObject({ host: expect.any(String), path_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const receiptText = fs.readFileSync(receiptPath(server.dir, "acme-growth"), "utf8");
    expect(receiptText).not.toContain("never-copied");
    expect(receiptText).not.toContain(secret);
    const instanceFile = fs.readFileSync(path.join(server.dir, ".codecast/packs/growth.toml"), "utf8");
    expect(Bun.TOML.parse(instanceFile)).toEqual({ product: { slug: "acme" }, accounts: { ads: secret }, ledgers: { cmo: "ct-2", ads: "ct-41" } });
    expect(instanceFile).not.toContain("never-copied");
    // The instance's own record: evidence, scoreboard, setup; status derives readiness and the one ask.
    await expect(evidenceTemplate(server.deps, "acme-growth", "ads_read", { ...options, status: "pass", source: "ct-1" })).rejects.toThrow(/Not an evidence check/);
    // The server row is registered by the receipt's key with everything but secret values.
    expect(bound.instanceId).toBe("inst-1");
    expect(server.instances[0]).toMatchObject({ instance_key: bound.key, instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: bound.template.hash, project_id: "project-1", role_id: "role-1", phase: "ready", config: { "product.slug": "acme" }, host: { dir: server.dir, device_id: "device-home" }, team_id: "team-1" });
    expect(JSON.stringify(server.instances[0])).not.toContain(secret);
    // Rerun: nothing new created, same ledgers, same row.
    const again = await bindTemplate(server.deps, "acme-growth", options);
    expect(again.ledgers).toEqual(bound.ledgers);
    expect(server.work).toHaveLength(2);
    expect(server.instances).toHaveLength(1);
    // A lesson goes to the server as a row on the template; publish and catalog reach their routes.
    await expect(lessonTemplate(server.deps, "acme-growth", "short", options)).resolves.toMatchObject({ status: "open" });
    expect(server.lessons[0]).toMatchObject({ instance_key: bound.key, body: "short", evidence: [] });
    await expect(lessonTemplate(server.deps, "acme-growth", "x", { ...options, evidence: ["broken"] })).rejects.toThrow(/label=link/);
    expect(await publishTemplate(server.deps, source, { team: "team-1", status: "canary" })).toMatchObject({ action: "created", template_id: "growth", team_id: "team-1" });
    expect(await publishTemplate(server.deps, source, { codecast: true })).toMatchObject({ as_codecast: true });
    expect(await catalogTemplates(server.deps, { team: "team-1" })).toEqual([{ template_id: "growth", team_id: "team-1" }]);
  }, 30000);
});

describe("the project's lead", () => {
  // Open by default (2026-10-22): a hire beside a lead is proposed with a
  // warning; a lead that keeps its reports inside its area refuses it.
  const leadServer = (keeps: boolean) => {
    const server = new Server(tmp());
    server.roles.push({ _id: "role-lead", short_id: "or-9", handle: "growth", name: "Growth lead", status: "paused", scope: { project_ids: ["project-1"], plan_ids: [] }, ...(keeps ? { keeps_reports_inside: true } : {}) }, { _id: "role-cos", short_id: "or-1", handle: "head-of-people", name: "Head of People", status: "active", scope: { project_ids: [], plan_ids: [] } }, { _id: "role-old", short_id: "or-2", handle: "old-lead", name: "Old", status: "retired", scope: { project_ids: ["project-1"], plan_ids: [] } });
    return server;
  };
  test("open by default: a hire beside an existing lead is proposed, and the decision says it watches beside the lead", async () => {
    const server = leadServer(false);
    const receipt = await installTemplate(server.deps, folder(manifest()), "acme", { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1" });
    expect(receipt.proposal).toMatchObject({ reports_to: "me" });
    expect(receipt.warnings).toContain("Project pr-1 already has a lead, @growth; this role will watch it beside that lead.");
  });
  test("a hire beside a lead that keeps its reports inside is refused; hiring under the lead is proposed; face and tenure ride the proposal", async () => {
    const m: any = { ...manifest(), schemaVersion: 2, version: "2.0.0" };
    m.role.avatar = "fox"; m.role.tenure = { kind: "program", then: "review" };
    const source = folder(m);
    const server = leadServer(true);
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1" };
    await expect(installTemplate(server.deps, source, "acme", options)).rejects.toThrow(/already has a lead, @growth.*--reports-to @growth/);
    await expect(installTemplate(server.deps, source, "acme", { ...options, reportsTo: "@head-of-people" })).rejects.toThrow(/already has a lead, @growth/);
    await expect(installTemplate(server.deps, source, "acme", { ...options, reportsTo: "@nobody" })).rejects.toThrow(/No active role @nobody/);
    await expect(installTemplate(server.deps, source, "acme", { ...options, reportsTo: "growth" })).rejects.toThrow(/me or @handle/);
    expect(server.writes()).toHaveLength(0);
    const receipt = await installTemplate(server.deps, source, "acme", { ...options, reportsTo: "@growth" });
    expect(receipt.proposal).toMatchObject({ reports_to: "@growth", avatar: "fox", tenure: { kind: "program", ends: { project: "pr-1" }, then: "review" }, trust: "direct" });
  });
});

describe("instance record, readiness and the loader", () => {
  test("setup ask, evidence, scoreboard and readiness flow through status and the routine's instructions", async () => {
    const m: any = { ...manifest(), schemaVersion: 2, version: "2.0.0",
      authority: [{ id: "site-write", kind: "write", label: "Ship pages into the working tree" }],
      setup: [{ id: "search-console", title: "Verify the domain", who: "human", unlocks: ["weekly"] }, { id: "measurement", title: "See one real event", who: "role" }],
      evidence: [{ id: "technical", title: "Crawler HTML verified", max_age: "7d", required_for: ["weekly"] }],
      scoreboard: [{ key: "primary_events_7d", label: "Primary events" }] };
    m.routines[0].mode = "apply"; m.routines[0].requires = { evidence: ["technical"] };
    const source = folder(m);
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1" };
    await installTemplate(server.deps, source, "acme", options);
    await expect(evidenceTemplate(server.deps, "acme", "technical", { ...options, status: "pass", source: "ct-9" })).rejects.toThrow(/approved and applied/);
    server.approve(); await reconcileTemplate(server.deps, "acme", options);
    let status = await templateStatus(server.deps, "acme", options);
    expect(status.ask).toMatchObject({ id: "search-console", who: "human", status: "open" });
    expect(status.readiness.weekly).toEqual({ ready: false, mode: "propose", missing: ["evidence technical has no pass"] });
    expect(status.readiness.ads).toEqual({ ready: true, mode: "propose", missing: [] });
    // The role may mark a person's step once it sees it done.
    await setupTemplate(server.deps, "acme", "search-console", { ...options, done: true });
    expect(status.readiness.ads).toEqual({ ready: true, mode: "propose", missing: [] });
    expect(server.triggers.find((t: any) => t.title === "Ads monitoring").status).toBe("scheduled");
    expect(server.triggers.find((t: any) => t.title === "CMO portfolio review").status).toBe("paused");
    await setupTemplate(server.deps, "acme", "measurement", { ...options, done: true, evidence: "ct-48703" });
    await evidenceTemplate(server.deps, "acme", "technical", { ...options, status: "pass", source: "https://codecast.sh/t/ct-48700", detail: ["routes=38"] });
    await reportTemplate(server.deps, "acme", ["primary_events_7d=7"], { ...options, source: "ct-48702" });
    // Before the host step the record lives on the receipt alone; after bind every write also reaches the server row.
    expect(server.recordCalls).toHaveLength(0);
    await bindTemplate(server.deps, "acme", options);
    await evidenceTemplate(server.deps, "acme", "technical", { ...options, status: "pass", source: "ct-48700" });
    expect(server.recordCalls.map((c) => c.endpoint)).toEqual(["/cli/org/template/evidence"]);
    expect(server.recordCalls[0]!.body).toMatchObject({ check: "technical", status: "pass", source: "ct-48700" });
    status = await templateStatus(server.deps, "acme", options);
    expect(status.readiness.weekly).toEqual({ ready: true, mode: "apply", missing: [] });
    expect(status.scoreboard.primary_events_7d).toMatchObject({ value: "7", source: "ct-48702" });
    expect(status.setup.map((r: any) => [r.id, r.status])).toEqual([["search-console", "done"], ["measurement", "done"]]);
    // Ready once its evidence passed: the host step turned it on, and its instructions carry the mode it runs in now.
    expect(server.triggers.find((t: any) => t.title === "CMO portfolio review").status).toBe("scheduled");
    expect(await templateInstructions(server.deps, "acme", "weekly", options)).toContain("grants remain authoritative.\nMode now: apply.\n\nRun weekly");
    // The pass ages out: same schedule, propose mode, and the run is told why.
    const receipt = readReceipt(server.dir, "acme");
    receipt.evidence!.technical!.observed_at = Date.now() - 9 * 86400000;
    atomicJson(receiptPath(server.dir, "acme"), receipt);
    const lapsed = await templateInstructions(server.deps, "acme", "weekly", options);
    expect(lapsed).toContain("Mode now: propose.\nNot met for weekly: evidence technical is 9 days old.\nPropose mode: read, draft and report; make no external change, spend nothing, publish nothing.");
    expect(await templateInstructions(server.deps, "acme", "charter", options)).not.toContain("Mode now");
  }, 30000);
  test("a setup step's guide is filled for the instance, carried by bind, returned by instructions; a mark from the role page reaches the terminal", async () => {
    const m: any = { ...manifest(), schemaVersion: 2, version: "2.0.0",
      inputs: [{ key: "product.domain", label: "Domain", kind: "string", required: true }],
      setup: [
        { id: "search-console", title: "Verify {{input.product.domain}} in Search Console", who: "human", unlocks: ["weekly"], how: "org/setup/search-console.md", price: "indexing signals for {{input.product.domain}}" },
        { id: "publora", title: "Connect Publora", who: "human" },
        { id: "measurement", title: "See one real event", who: "role", how: "org/setup/measurement.md" },
      ] };
    const source = folder(m);
    fs.mkdirSync(path.join(source, "org/setup"));
    fs.writeFileSync(path.join(source, "org/setup/search-console.md"), "Verify {{input.product.domain}} for {{instance}} in {{project.dir}}.\nThe script is at {{template.root}}/scripts/verify.sh.");
    fs.writeFileSync(path.join(source, "org/setup/measurement.md"), "Name the event for {{project.name}}.");
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1", session: "sess-1", input: ["product.domain=acme.io"] };
    await installTemplate(server.deps, source, "acme", options);
    server.approve(); await reconcileTemplate(server.deps, "acme", options);
    const receipt = await bindTemplate(server.deps, "acme", options);
    // Bind hands the server every step's words with this instance's values: the role page shows these.
    const guide = `Verify acme.io for acme in ${receipt.project.dir}.\nThe script is at ${receipt.template.root}/scripts/verify.sh.`;
    expect(server.instances[0].setup_text).toEqual({
      "search-console": { title: "Verify acme.io in Search Console", price: "indexing signals for acme.io", guide },
      publora: { title: "Connect Publora" },
      measurement: { title: "See one real event", guide: "Name the event for Product." },
    });
    // The role hands a person the same guide.
    const handed = await templateInstructions(server.deps, "acme", "setup:search-console", options);
    expect(handed).toContain("Setup step search-console: Verify acme.io in Search Console (indexing signals for acme.io)");
    expect(handed).toContain("A person's step");
    expect(handed.endsWith(guide)).toBe(true);
    expect(await templateInstructions(server.deps, "acme", "setup:measurement", options)).toContain("The role's own step.\n\nName the event for Product.");
    expect(await templateInstructions(server.deps, "acme", "setup:publora", options)).toContain("no written guide");
    await expect(templateInstructions(server.deps, "acme", "setup:nope", options)).rejects.toThrow(/Not a setup item/);
    // The terminal's list carries the filled titles and prices, never the guides.
    let status = await templateStatus(server.deps, "acme", options);
    expect(status.ask).toMatchObject({ id: "search-console", title: "Verify acme.io in Search Console", price: "indexing signals for acme.io" });
    expect(status.setup.every((row: any) => row.guide === undefined)).toBe(true);
    // A person skips the step on the role page: the server row holds the mark, and the role's next read moves past it.
    server.instances[0].setup_marks = { "search-console": { status: "skipped" } };
    status = await templateStatus(server.deps, "acme", options);
    expect(status.ask).toMatchObject({ id: "publora" });
    const rows = await setupTemplate(server.deps, "acme", undefined, options) as any[];
    expect(rows.map((r) => [r.id, r.status])).toEqual([["search-console", "skipped"], ["publora", "open"], ["measurement", "open"]]);
    expect(readReceipt(server.dir, "acme").setup).toEqual({ "search-console": { status: "skipped" } });
    // Reopened on the page: the ask returns. A mark the receipt alone holds is kept.
    await setupTemplate(server.deps, "acme", "measurement", { ...options, done: true, evidence: "ct-1" });
    server.instances[0].setup_marks = { "search-console": { status: "open" } };
    status = await templateStatus(server.deps, "acme", options);
    expect(status.ask).toMatchObject({ id: "search-console" });
    expect(status.setup.map((r: any) => [r.id, r.status])).toEqual([["search-console", "open"], ["publora", "open"], ["measurement", "done"]]);
  }, 30000);
});

describe("the host step for a hire accepted on the web (org-hire.md H1, H3)", () => {
  const hired = (): any => ({ ...manifest(), schemaVersion: 2, version: "2.0.0", instance_file: ".codecast/packs/growth.toml", inputs: [
    { key: "product.slug", label: "Short name", kind: "string", required: true },
    { key: "accounts.ads", label: "Ads credentials", kind: "secret" },
  ], ledgers: [{ id: "cmo", title: "CMO ledger for {{input.product.slug}}" }] });
  test("a snapshot reads back to the same digest and a tampered one is refused", async () => {
    const { artifactFromSnapshot, snapshotArtifact } = await import("./orgTemplateArtifact");
    const artifact = readArtifact(folder(hired()));
    const back = artifactFromSnapshot(snapshotArtifact(artifact), artifact.hash);
    expect(back.hash).toBe(artifact.hash);
    expect([...back.files.keys()].sort()).toEqual([...artifact.files.keys()].sort());
    const tampered = JSON.parse(snapshotArtifact(artifact).toString("utf8"));
    tampered.files[1].bytes = Buffer.from("changed").toString("base64");
    expect(() => artifactFromSnapshot(JSON.stringify(tampered), artifact.hash)).toThrow(/does not match the published digest/);
    expect(() => artifactFromSnapshot(JSON.stringify({ schemaVersion: 1, files: [{ name: "../x", bytes: "" }] }))).toThrow();
  });
  test("bind with no receipt adopts the server's row, installs the release from the record, seats and arms the role, then binds", async () => {
    const source = folder(hired());
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1" };
    // Nothing hired yet: bind says so instead of inventing a receipt.
    await expect(bindTemplate(server.deps, "acme-growth", options)).rejects.toThrow(/No instance acme-growth here or on the server/);
    // Publish uploads the snapshot; CHANGELOG.md rides along by default.
    fs.writeFileSync(path.join(source, "CHANGELOG.md"), "## 2.0.0\nFirst.");
    const published: any = await publishTemplate(server.deps, source, { team: "team-1", status: "stable" });
    expect(published.storage_id).toBe("st-1");
    expect(published.changelog).toBe("## 2.0.0\nFirst.");
    expect(new TextDecoder().decode(server.blobs["st-1"])).toContain("org-template.json");
    // The web hire's apply core wrote the role and the instance row awaiting its host.
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active", charter: "Owns growth for Acme." });
    server.instances.push({ _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: published.digest, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "stable", config: { "product.slug": "acme" }, workspace: "team:team-1" });
    const secret = path.join(tmp(), "ads.json");
    fs.writeFileSync(secret, "{\"token\":\"never-copied\"}", { mode: 0o600 });
    const bound = await bindTemplate(server.deps, "acme-growth", { ...options, secret: [`accounts.ads=${secret}`] });
    // The release is frozen from the snapshot exactly as a folder install freezes it.
    expect(bound.template.root).toBe(path.join(server.dir, ".codecast/org-templates/releases/growth", `2.0.0-${published.digest}`));
    expect(readArtifact(bound.template.root).hash).toBe(published.digest);
    expect(bound.phase).toBe("ready");
    expect(bound.role).toMatchObject({ id: "role-1", handle: "acme-cmo", sessionId: "standing-1" });
    expect(bound.config).toEqual({ "product.slug": "acme" });
    // Seated and armed: the standing session was provisioned, the routines created and turned on.
    expect(server.calls.some((c) => c.endpoint === "/cli/role/provision")).toBe(true);
    // The role's charter is the loader for the pinned release, as a terminal install
    // proposes it, written by the server on the hire's accept before the standing
    // session is seated and briefed: a terminal's own charter write is refused.
    const charterAt = server.calls.findIndex((c) => c.endpoint === "/cli/org/template/charter");
    expect(charterAt).toBeGreaterThan(-1);
    expect(charterAt).toBeLessThan(server.calls.findIndex((c) => c.endpoint === "/cli/role/provision"));
    expect(server.calls[charterAt].body).toMatchObject({ project_id: "project-1", instance: "acme-growth", role_id: "role-1", dir: server.dir, team_id: "team-1" });
    expect(server.roles[0].charter).toBe(`Owns growth for Acme.\n\n${loaderPrompt(bound, "charter")}`);
    expect(server.triggers.map((t: any) => [t.title, t.status])).toEqual([["CMO portfolio review", "scheduled"], ["Ads monitoring", "scheduled"]]);
    // The server row is the same row, taken over by the receipt's key, ready, with the secret by hash only.
    expect(server.instances).toHaveLength(1);
    expect(server.instances[0]).toMatchObject({ _id: "inst-1", instance_key: bound.key, phase: "ready", role_id: "role-1", host: { dir: server.dir }, ledgers: { cmo: { shortId: "ct-1" } } });
    expect(server.instances[0].bindings["accounts.ads"].path_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(server.instances[0])).not.toContain("never-copied");
    expect(bound.instanceId).toBe("inst-1");
    expect(fs.readFileSync(path.join(server.dir, ".codecast/packs/growth.toml"), "utf8")).toContain(secret);
    // A rerun reads the receipt it wrote; nothing is provisioned or created twice.
    const provisions = server.calls.filter((c) => c.endpoint === "/cli/role/provision").length;
    const charterSets = server.calls.filter((c) => c.endpoint === "/cli/org/template/charter").length;
    const again = await bindTemplate(server.deps, "acme-growth", options);
    expect(again.key).toBe(bound.key);
    expect(server.calls.filter((c) => c.endpoint === "/cli/org/template/charter").length).toBe(charterSets);
    expect(server.calls.filter((c) => c.endpoint === "/cli/role/provision").length).toBe(provisions);
    expect(server.triggers).toHaveLength(2);
    // The receipt is a full one: status and instructions work on it.
    const status = await templateStatus(server.deps, "acme-growth", options);
    expect(status.routines.weekly.status).toBe("scheduled");
    expect(await templateInstructions(server.deps, "acme-growth", "charter", options)).toContain("Own Product only");
  });
  test("bind moves the instance to an accepted upgrade from the record, or to --to, through the journalled upgrade; nothing waiting binds in place", async () => {
    const source = folder(hired());
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1" };
    const first: any = await publishTemplate(server.deps, source, { team: "team-1", status: "stable" });
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active" });
    server.instances.push({ _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: first.digest, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "canary", config: { "product.slug": "acme" }, workspace: "team:team-1" });
    const bound = await bindTemplate(server.deps, "acme-growth", options);
    expect(bound.template.version).toBe("2.0.0");
    // The publisher's next release: a prompt changed, a version bumped, published and rolled out to this canary instance (pending_upgrade on the row).
    fs.writeFileSync(path.join(source, "org/ads.md"), "Run ads with the new budget rule for {{instance}}.");
    const m = JSON.parse(fs.readFileSync(path.join(source, "org-template.json"), "utf8")); m.version = "2.0.1"; fs.writeFileSync(path.join(source, "org-template.json"), JSON.stringify(m));
    const second: any = await publishTemplate(server.deps, source, { team: "team-1", status: "canary" });
    expect(second.digest).not.toBe(first.digest);
    server.instances[0].pending_upgrade = { to: "2.0.1", digest: second.digest };
    const moved = await bindTemplate(server.deps, "acme-growth", options);
    expect(moved.template).toMatchObject({ version: "2.0.1", hash: second.digest });
    expect(moved.phase).toBe("ready");
    expect(readArtifact(moved.template.root).files.get("org/ads.md")!.toString("utf8")).toContain("new budget rule");
    // The journal of the upgrade is the same one a folder upgrade leaves.
    expect(fs.existsSync(receiptPath(server.dir, "acme-growth") + `.before-${first.digest}.json`)).toBe(true);
    expect(server.instances[0]).toMatchObject({ version: "2.0.1", digest: second.digest });
    // Nothing waiting: a rerun binds in place.
    delete server.instances[0].pending_upgrade;
    expect((await bindTemplate(server.deps, "acme-growth", options)).template.version).toBe("2.0.1");
    // --to by hand: an unpublished version is refused by name; the first release rolls back.
    await expect(bindTemplate(server.deps, "acme-growth", { ...options, to: "9.9.9" })).rejects.toThrow(/9\.9\.9 is not a published release \(published: 2\.0\.0, 2\.0\.1\)/);
    expect((await bindTemplate(server.deps, "acme-growth", { ...options, to: "2.0.0" })).template.hash).toBe(first.digest);
    await expect(bindTemplate(server.deps, "nothing", { ...options, to: "2.0.0" })).rejects.toThrow(/No instance nothing/);
  });
  test("an answer changed on the role page reaches the pack on the next bind; a value changed in the pack survives an unattended upgrade and becomes the answer", async () => {
    const m = hired();
    m.inputs.push({ key: "budget.ads_daily_usd", label: "Ads per day", kind: "money", required: true });
    const source = folder(m);
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1" };
    const pack = path.join(server.dir, ".codecast/packs/growth.toml");
    const first: any = await publishTemplate(server.deps, source, { team: "team-1", status: "stable" });
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active" });
    server.instances.push({ _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: first.digest, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "stable", config: { "product.slug": "acme", "budget.ads_daily_usd": "10" }, workspace: "team:team-1" });
    await bindTemplate(server.deps, "acme-growth", options);
    expect(Bun.TOML.parse(fs.readFileSync(pack, "utf8"))).toMatchObject({ budget: { ads_daily_usd: 10 } });
    // A hand edit to the pack, as the role made after the person raised the budget in a task.
    fs.writeFileSync(pack, fs.readFileSync(pack, "utf8").replace("ads_daily_usd = 10", "ads_daily_usd = 20   # raised Oct 16"));
    fs.writeFileSync(path.join(source, "org/ads.md"), "Run ads, next release.");
    const next = JSON.parse(fs.readFileSync(path.join(source, "org-template.json"), "utf8")); next.version = "2.0.1"; fs.writeFileSync(path.join(source, "org-template.json"), JSON.stringify(next));
    const second: any = await publishTemplate(server.deps, source, { team: "team-1", status: "stable" });
    // The preview names the pack value it keeps, overwrites nothing, and changes nothing.
    const preview = await upgradeTemplate(server.deps, "acme-growth", source, options);
    expect(preview.drift).toEqual({ file: ".codecast/packs/growth.toml", values: [], kept: [{ key: "budget.ads_daily_usd", file: 20, receipt: 10 }] });
    expect(fs.readFileSync(pack, "utf8")).toContain("ads_daily_usd = 20");
    // Applied by the rollout with nobody reading the preview, the pack keeps 20, and the receipt
    // and the server row (the role page) take it as the answer.
    server.instances[0].pending_upgrade = { to: "2.0.1", digest: second.digest };
    expect((await bindTemplate(server.deps, "acme-growth", options)).template.version).toBe("2.0.1");
    expect(fs.readFileSync(pack, "utf8")).toContain("ads_daily_usd = 20   # raised Oct 16");
    expect(readReceipt(server.dir, "acme-growth").config).toMatchObject({ "budget.ads_daily_usd": "20" });
    expect(server.instances[0].config).toMatchObject({ "budget.ads_daily_usd": "20" });
    delete server.instances[0].pending_upgrade;
    expect((await upgradeTemplate(server.deps, "acme-growth", source, options)).drift).toMatchObject({ values: [], kept: [] });
    // The person changes the answer on the role page (orgTemplates.answer patches the row and queues this bind):
    // the answer moved since the last write, so it reaches the receipt and the pack.
    server.instances[0].config = { ...server.instances[0].config, "budget.ads_daily_usd": "15" };
    const rebound = await bindTemplate(server.deps, "acme-growth", options);
    expect(rebound.config).toMatchObject({ "budget.ads_daily_usd": "15" });
    expect(fs.readFileSync(pack, "utf8")).toContain("ads_daily_usd = 15   # raised Oct 16");
    // A role-page change and a pack edit at once: the role page moved since the last write, so it wins.
    fs.writeFileSync(pack, fs.readFileSync(pack, "utf8").replace("ads_daily_usd = 15", "ads_daily_usd = 25"));
    server.instances[0].config = { ...server.instances[0].config, "budget.ads_daily_usd": "12" };
    expect((await upgradeTemplate(server.deps, "acme-growth", source, options)).drift).toMatchObject({ values: [{ key: "budget.ads_daily_usd", file: 25, receipt: 12 }], kept: [] });
    await bindTemplate(server.deps, "acme-growth", options);
    expect(fs.readFileSync(pack, "utf8")).toContain("ads_daily_usd = 12");
  });
  test("lessons are listed for an instance or a template, judged by the publisher; the opt-in is read and set; the pass asks again while instances remain", async () => {
    const f = await ready();
    await bindTemplate(f.server.deps, "product", f.options);
    await lessonTemplate(f.server.deps, "product", "The weekly review should open with last week's numbers, not the plan.", { ...f.options, evidence: "ledger=ct-1" });
    expect(await listLessons(f.server.deps, "product", { ...f.options, instance: true })).toHaveLength(1);
    expect(await listLessons(f.server.deps, "growth", { ...f.options, status: "accepted" })).toEqual([]);
    expect(await setLessonStatus(f.server.deps, ["lesson-1"], { accept: true })).toEqual([{ id: "lesson-1", status: "accepted", released_in: undefined }]);
    expect(await setLessonStatus(f.server.deps, ["lesson-1"], { releasedIn: "1.2.1" })).toEqual([{ id: "lesson-1", status: "released", released_in: "1.2.1" }]);
    await expect(setLessonStatus(f.server.deps, ["lesson-1"], {})).rejects.toThrow(/exactly one/);
    // The session this test runs inside must not reach the server as the caller.
    const env = { CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID, CODECAST_SESSION_ID: process.env.CODECAST_SESSION_ID, CODECAST_MANAGED_SESSION: process.env.CODECAST_MANAGED_SESSION };
    for (const key of Object.keys(env)) delete process.env[key];
    try {
      expect(await templateLearning(f.server.deps, undefined, f.options)).toMatchObject({ enabled: false });
      expect(await templateLearning(f.server.deps, "on", { team: "team-1" })).toMatchObject({ enabled: true });
      expect(await templateLearning(f.server.deps, "off", { team: "team-1", session: "session-1" })).toMatchObject({ enabled: false });
    } finally { for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value; }
    f.server.passes = [{ template_id: "growth", read: 2, failed: 0, filed: [{ id: "l-1" }], refused: { name: 1 }, remaining: 1 }, { template_id: "growth", read: 1, failed: 1, filed: [], refused: { url: 1 }, remaining: 1, errors: ["the model API answered 400: Your credit balance is too low"] }];
    // A failed call's cause comes back as the model API gave it, so the publisher reads a spent balance, not a guess.
    expect(await learnPass(f.server.deps, "growth")).toEqual({ template_id: "growth", read: 3, failed: 1, filed: [{ id: "l-1" }], refused: { name: 1, url: 1 }, remaining: 1, errors: ["the model API answered 400: Your credit balance is too low"] });
    expect(f.server.calls.filter((c) => c.endpoint === "/cli/org/template/learn/pass")).toHaveLength(2);
  });
  test("several folders publish in one run; a broken one is reported beside the rest", async () => {
    const server = new Server(tmp());
    const good = folder(hired());
    const bad = tmp(); fs.writeFileSync(path.join(bad, "org-template.json"), "{}");
    const rows = await publishTemplates(server.deps, [good, bad, "/nowhere/at/all"], { codecast: true, status: "canary" });
    expect(rows[0]).toMatchObject({ folder: good, template_id: "growth", version: "2.0.0", action: "created", class: "structure" });
    expect(rows[1]!.error).toMatch(/missing or unknown fields/);
    expect(rows[2]!.error).toMatch(/ENOENT|no such/i);
    expect(Object.keys(server.releases)).toHaveLength(1);
    expect(Object.keys(server.blobs)).toHaveLength(1);
  });
  test("a dry run uploads nothing and says the class; yank needs a reason; yank and retire speak as the publisher", async () => {
    const server = new Server(tmp());
    const [dry] = await publishTemplates(server.deps, [folder(hired())], { codecast: true, dryRun: true });
    expect(dry).toMatchObject({ template_id: "growth", version: "2.0.0", class: "structure", dry_run: true });
    expect(Object.keys(server.blobs)).toHaveLength(0);
    expect(server.calls.find((c) => c.endpoint === "/cli/org/template/publish")!.body).toMatchObject({ dry_run: true, as_codecast: true });
    await expect(yankRelease(server.deps, "growth", "2.0.0", { codecast: true })).rejects.toThrow(/--reason/);
    expect(await yankRelease(server.deps, "growth", "2.0.0", { codecast: true, reason: "posts twice" })).toMatchObject({ endpoint: "/cli/org/template/yank", template_id: "growth", version: "2.0.0", reason: "posts twice", as_codecast: true });
    expect(await retireTemplate(server.deps, "growth", { team: "team-1", undo: true })).toMatchObject({ endpoint: "/cli/org/template/retire", template_id: "growth", undo: true, team_id: "team-1" });
  });
  test("a release published without its snapshot cannot be installed from the record, and two projects with one name need --project", async () => {
    const source = folder(hired());
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, team: "team-1" };
    const artifact = readArtifact(source);
    server.releases[artifact.hash] = { manifest: artifact.manifest, storage_url: null };
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active" });
    const row = { _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: artifact.hash, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "stable", config: { "product.slug": "acme" } };
    server.instances.push(row, { ...row, _id: "inst-2", project_id: "project-2", instance_key: "pending:project-2:acme-growth" });
    await expect(bindTemplate(server.deps, "acme-growth", options)).rejects.toThrow(/Several projects have an instance named acme-growth; pass --project/);
    await expect(bindTemplate(server.deps, "acme-growth", { ...options, project: "project-1" })).rejects.toThrow(/published without its snapshot/);
    expect(fs.existsSync(receiptPath(server.dir, "acme-growth"))).toBe(false);
  });
});

describe("tools a template ships", () => {
  const tooled = (): any => ({ ...manifest(), schemaVersion: 2, version: "2.0.0", inputs: [{ key: "product.slug", label: "Short name", kind: "string", required: true }],
    tools: [{ id: "hello", kind: "command", path: "scripts/hello.sh", run: "sh", summary: "Say which version ran", needs: ["sh"] }, { id: "kickoff", kind: "skill", path: "skills/kickoff" }] });
  function tooledFolder(m = tooled()): string {
    const root = folder(m);
    fs.writeFileSync(path.join(root, "org/charter.md"), "Own {{project.name}}. Greet with {{tool.hello}} world. Start from {{tool.kickoff}}.");
    fs.mkdirSync(path.join(root, "scripts")); fs.mkdirSync(path.join(root, "skills/kickoff"), { recursive: true });
    // A tool file runs as published: braces in it are code, never tokens.
    fs.writeFileSync(path.join(root, "scripts/hello.sh"), 'echo "v1 $CODECAST_TEMPLATE_INSTANCE $1 ${HOME:+x}" > "$CODECAST_PROJECT_DIR/out.txt"\n');
    fs.writeFileSync(path.join(root, "skills/kickoff/SKILL.md"), "---\nname: kickoff\ndescription: Set up the project's growth instance\n---\nSteps.");
    return root;
  }
  async function hiredWithTools() {
    const source = tooledFolder();
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1" };
    const first: any = await publishTemplate(server.deps, source, { codecast: true, status: "stable" });
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active" });
    server.instances.push({ _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: first.digest, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "stable", config: { "product.slug": "acme" }, workspace: "team:team-1" });
    await bindTemplate(server.deps, "acme-growth", options);
    return { server, options, first };
  }
  test("inspect refuses a tool that is missing, misshapen or undeclared", () => {
    expect(readArtifact(tooledFolder()).manifest.tools).toHaveLength(2);
    const broken = (edit: (root: string, m: any) => void) => { const m = tooled(); const root = tooledFolder(m); edit(root, m); fs.writeFileSync(path.join(root, "org-template.json"), JSON.stringify(m)); return () => readArtifact(root); };
    expect(broken((root) => fs.rmSync(path.join(root, "scripts/hello.sh")))).toThrow(/hello: scripts\/hello.sh is not a file/);
    expect(broken((root) => fs.writeFileSync(path.join(root, "skills/kickoff/SKILL.md"), "no frontmatter"))).toThrow(/no description/);
    expect(broken((_, m) => { delete m.tools[0].run; })).toThrow(/not executable/);
    expect(broken((_, m) => { m.tools[0].run = "perl"; })).toThrow(/tool.run must be one of/);
    expect(broken((_, m) => { m.tools[1].summary = "two homes"; })).toThrow(/SKILL.md description/);
    expect(broken((_, m) => { m.tools.push({ ...m.tools[0] }); })).toThrow(/duplicate tool id/);
    expect(broken((root) => fs.writeFileSync(path.join(root, "org/weekly.md"), "Use {{tool.missing}}"))).toThrow(/Unknown template token: tool.missing/);
    expect(() => validateTemplate({ ...tooled(), schemaVersion: 1 })).toThrow("unknown fields");
  });
  test("the role reads its tools in every instructions answer and runs them from the pin", async () => {
    const { server, options } = await hiredWithTools();
    const charter = await templateInstructions(server.deps, "acme-growth", "charter", options);
    const run = `cast org template run 'acme-growth' 'hello' --dir '${server.dir}' --`;
    expect(charter).toContain("Tools this template ships.");
    expect(charter).toContain(`- hello (command): Say which version ran\n  Run: ${run} <args>`);
    expect(charter).toContain("- kickoff (skill): Set up the project's growth instance");
    expect(charter).toContain(`Greet with ${run} world.`);
    expect(charter).toMatch(/Start from \/.*\/releases\/growth\/2\.0\.0-[a-f0-9]{64}\/skills\/kickoff\/SKILL\.md\./);
    expect(listTools("acme-growth", options).tools.map((t) => [t.id, t.kind, t.missing])).toEqual([["hello", "command", []], ["kickoff", "skill", []]]);
    expect(runTool("acme-growth", "hello", ["world"], options)).toBe(0);
    expect(fs.readFileSync(path.join(server.dir, "out.txt"), "utf8")).toBe("v1 acme-growth world x\n");
    expect(() => runTool("acme-growth", "kickoff", [], options)).toThrow(/kickoff is a skill: read/);
    expect(() => runTool("acme-growth", "nope", [], options)).toThrow(/ships no tool nope \(it ships: hello, kickoff\)/);
  });
  test("edit, try, diff and release: the instance runs the edited tool, the change goes upstream as a lesson", async () => {
    const { server, options, first } = await hiredWithTools();
    expect(() => diffTemplate("acme-growth", options)).toThrow(/No draft for acme-growth/);
    const draft = editTemplate("acme-growth", options);
    expect(draft).toMatchObject({ created: true, from: "growth@2.0.0", draft: draftRoot(server.dir, "acme-growth") });
    expect(editTemplate("acme-growth", options).created).toBe(false);
    expect(diffTemplate("acme-growth", options)).toMatchObject({ class: null });
    fs.writeFileSync(path.join(draft.draft, "scripts/hello.sh"), 'echo "v2 $1" > "$CODECAST_PROJECT_DIR/out.txt"\n');
    // The draft runs on request; the pin keeps running until a release moves it.
    runTool("acme-growth", "hello", ["draft"], { ...options, draft: true });
    expect(fs.readFileSync(path.join(server.dir, "out.txt"), "utf8")).toBe("v2 draft\n");
    runTool("acme-growth", "hello", ["pin"], options);
    expect(fs.readFileSync(path.join(server.dir, "out.txt"), "utf8")).toStartWith("v1 acme-growth pin");
    const diff = diffTemplate("acme-growth", { ...options, patch: true });
    expect(diff).toMatchObject({ from: "growth@2.0.0", added: [], changed: ["scripts/hello.sh"], removed: [], class: "content", version: "2.0.1" });
    expect(diff.patch).toContain("+echo \"v2 $1\"");
    await expect(releaseDraft(server.deps, "acme-growth", options)).rejects.toThrow(/--changelog/);
    const released = await releaseDraft(server.deps, "acme-growth", { ...options, changelog: "Greets with the version that ran." });
    expect(released).toMatchObject({ from: "growth@2.0.0", to: "growth@2.0.1", class: "content", workspace: "team:team-1" });
    // Codecast's template, edited in a team: filed upstream before the instance left it, then published as the team's own copy.
    expect(server.lessons).toHaveLength(1);
    expect(server.lessons[0].body).toContain("Greets with the version that ran.");
    expect(server.lessons[0].body).toContain("changed scripts/hello.sh");
    expect(server.calls.filter((c) => c.endpoint === "/cli/org/template/publish").at(-1)!.body).toMatchObject({ team_id: "team-1", status: "canary" });
    expect(readReceipt(server.dir, "acme-growth").template.version).toBe("2.0.1");
    expect(readReceipt(server.dir, "acme-growth").template.hash).not.toBe(first.digest);
    expect(server.instances[0]).toMatchObject({ version: "2.0.1" });
    expect(fs.existsSync(draft.draft)).toBe(false);
    const changelog = readArtifact(readReceipt(server.dir, "acme-growth").template.root).files.get("CHANGELOG.md")!.toString("utf8");
    expect(changelog).toStartWith("## 2.0.1\n\nGreets with the version that ran.");
    // The same call the role makes now runs the new version.
    runTool("acme-growth", "hello", ["after"], options);
    expect(fs.readFileSync(path.join(server.dir, "out.txt"), "utf8")).toBe("v2 after\n");
  });
  test("a declared tool is structure and needs a minor version; a widened authority is a person's to publish", async () => {
    const { server, options } = await hiredWithTools();
    server.templateWorkspace = "team:team-1";
    const { draft } = editTemplate("acme-growth", options);
    const m = JSON.parse(fs.readFileSync(path.join(draft, "org-template.json"), "utf8"));
    fs.writeFileSync(path.join(draft, "scripts/bye.sh"), "echo bye\n");
    m.tools.push({ id: "bye", kind: "command", path: "scripts/bye.sh", run: "sh", summary: "Say goodbye" });
    fs.writeFileSync(path.join(draft, "org-template.json"), JSON.stringify(m));
    expect(diffTemplate("acme-growth", options)).toMatchObject({ class: "structure", version: "2.1.0", added: ["scripts/bye.sh"], why: ["tool bye added"] });
    m.authority = [{ id: "spend", kind: "spend", label: "Spend money" }];
    fs.writeFileSync(path.join(draft, "org-template.json"), JSON.stringify(m));
    await expect(releaseDraft(server.deps, "acme-growth", { ...options, changelog: "More power" })).rejects.toThrow(/A role never widens its own authority/);
    delete m.authority;
    fs.writeFileSync(path.join(draft, "org-template.json"), JSON.stringify(m));
    const released = await releaseDraft(server.deps, "acme-growth", { ...options, changelog: "Adds bye." });
    // The team's own template: no lesson upstream, just its next version.
    expect(released).toMatchObject({ to: "growth@2.1.0", class: "structure" });
    expect(server.lessons).toHaveLength(0);
    expect(listTools("acme-growth", options).tools.map((t) => t.id)).toEqual(["hello", "kickoff", "bye"]);
  });
});

describe("a hire that left an answer blank, and a bind run from the wrong folder", () => {
  const asks = (): any => ({ ...manifest(), schemaVersion: 2, version: "2.0.0", instance_file: ".codecast/packs/growth.toml",
    inputs: [{ key: "product.slug", label: "Short name", kind: "string", required: true }, { key: "product.domain", label: "Apex domain", kind: "string" }],
    setup: [{ id: "search-console", title: "Verify {{input.product.domain}} in Google Search Console", who: "human", how: "org/setup/search-console.md" }] });
  async function webHire(m = asks()) {
    const source = folder(m);
    fs.mkdirSync(path.join(source, "org/setup"));
    fs.writeFileSync(path.join(source, "org/setup/search-console.md"), "Add {{input.product.domain}} as a domain property.");
    const server = new Server(tmp());
    const options: TemplateOptions = { dir: server.dir, project: "project-1", team: "team-1" };
    const published: any = await publishTemplate(server.deps, source, { team: "team-1", status: "stable" });
    server.roles.push({ _id: "role-1", short_id: "or-1", handle: "acme-cmo", name: "CMO", scope: { project_ids: ["project-1"], plan_ids: [] }, trust: "understand", status: "active" });
    server.instances.push({ _id: "inst-1", instance_key: "pending:project-1:acme-growth", instance: "acme-growth", template_id: "growth", version: "2.0.0", digest: published.digest, project_id: "project-1", role_id: "role-1", phase: "awaiting_host", update_policy: "stable", config: { "product.slug": "acme" }, workspace: "team:team-1" });
    return { server, options };
  }
  test("a missing answer reads as its label and is asked for; one given on the page reaches the host's words and instance file", async () => {
    const { server, options } = await webHire();
    const bound = await bindTemplate(server.deps, "acme-growth", options);
    // Never "Verify  in": the label stands where the answer belongs, and the item names what it needs.
    expect(server.instances[0].setup_text["search-console"]).toEqual({ title: "Verify [Apex domain] in Google Search Console", guide: "Add [Apex domain] as a domain property.", needs: ["product.domain"] });
    expect(await templateInstructions(server.deps, "acme-growth", "setup:search-console", options)).toContain("Add [Apex domain] as a domain property.");
    expect(bound.config).toEqual({ "product.slug": "acme" });
    // A person answers on the role page (the row's config); the next host step pulls it in.
    server.instances[0].config = { ...server.instances[0].config, "product.domain": "acme.io" };
    const again = await bindTemplate(server.deps, "acme-growth", options);
    expect(again.config).toEqual({ "product.slug": "acme", "product.domain": "acme.io" });
    expect(server.instances[0].setup_text["search-console"]).toEqual({ title: "Verify acme.io in Google Search Console", guide: "Add acme.io as a domain property." });
    expect(fs.readFileSync(path.join(server.dir, ".codecast/packs/growth.toml"), "utf8")).toContain('domain = "acme.io"');
  });
  test("bind adopting a web hire refuses a folder that is not the project's checkout on this machine, and names the right one", async () => {
    const { server, options } = await webHire();
    const parent = tmp();
    await expect(bindTemplate(server.deps, "acme-growth", { ...options, dir: parent })).rejects.toThrow(new RegExp(`acme-growth works on Product, whose checkout on this machine is ${server.dir}, not ${parent}\\. Run: cast org template bind 'acme-growth' --dir '${server.dir}'`));
    expect(fs.existsSync(path.join(parent, ".codecast/org-templates/acme-growth.json"))).toBe(false);
    // Run in the project's folder, it binds.
    expect((await bindTemplate(server.deps, "acme-growth", options)).project.dir).toBe(server.dir);
  });
});

// The update policy is the person's to change after the hire: bind carries it to
// the server row, and a bind that names none leaves it as it was.
test("bind --update-policy changes how releases reach the instance; a plain bind keeps it", async () => {
  const f = fixture(); await f.install(); f.server.approve(); await f.reconcile();
  await bindTemplate(f.server.deps, "product", { ...f.options, updatePolicy: "canary" });
  expect(f.server.instances[0].update_policy).toBe("canary");
  await bindTemplate(f.server.deps, "product", f.options);
  expect(f.server.instances[0].update_policy).toBe("canary");
});
