import { describe, expect, test } from "bun:test";
import ts from "typescript";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DELETE_ACTIONS, OTHER_ROW_DELETES, UNORDERED_DELETES } from "../mutativeMiddleware";

// DELETE_ACTIONS (mutativeMiddleware.ts) tells the engine which dispatch
// actions delete rows, so a live send of one waits for any older unconfirmed
// create of a row its args name. The engine cannot tell such a delete from any
// other args-only write; this guard derives the set from the server instead.
//
// It parses every module under packages/convex/convex and walks, from each
// registered dispatch side effect (dispatch.ts SIDE_EFFECTS, keyed by the
// action name the client dispatches), everything the handler reaches: calls
// and references to functions in the same file or imported ones,
// `api.x.y` / `internal.x.y` references (ctx.runMutation, ctx.scheduler), and
// other SIDE_EFFECTS entries. A delete is a `.delete(...)` on a db (ctx.db, a
// data context named db) or a view writer, or a patch that tombstones a row
// (deleted_at, removed_at or archived_at set to a value). The forwarding
// `delete` methods of db wrappers are not sites themselves: their callers are.
//
// A delete reached only through DELIVERY_BOUNDARIES or at an INCIDENTAL_DELETES
// site is not the action's own delete (it removes a server-derived or
// bookkeeping row no client action creates by id). Every other reached delete
// makes the action a deleting action, and each deleting action is classified
// exactly once: DELETE_ACTIONS (its deleted rows are named in its args; the
// engine gets these), OTHER_ROW_DELETES (rows not named, never created
// optimistically by a client) or UNORDERED_DELETES (rows not named that a
// client can create; the engine cannot order them).

const CONVEX = resolve(import.meta.dir, "../../../convex/convex");

/** Functions the walk does not enter: fan-out machinery whose deletes are its own queue, lease and index rows. */
const DELIVERY_BOUNDARIES: Record<string, string> = {
  "pendingMessages.ts#enqueuePendingMessage": "delivers a message to a session; deletes only its own owner/lease/queue rows",
  "pendingMessageWrites.ts#wakeHostedConversation": "wakes a hosted turn; deletes turn leases",
  "assistant/entry.ts#wake": "wakes a hosted turn; deletes turn leases",
  "notificationRouter.ts#emitNotification": "routes a notification; deletes push queue rows",
  "notificationRouter.ts#emit": "routes a notification; deletes push queue rows",
  "pushRouter.ts#enqueuePush": "push queue maintenance",
  "messages.ts#writeMessageBatch": "appends transcript messages; deletes superseded banners and file-change duplicates",
  "lib/sessionNotify.ts#deliverSessionNotification": "session notification delivery; deletes its own delivery rows",
  "lib/sessionNotify.ts#deliverSessionNotificationToParties": "session notification delivery; deletes its own delivery rows",
  "lib/agentTaskRows.ts#scheduleProjectFire": "fires a trigger, which starts a new session; what that start deletes is the new session's own rows",
  "lib/triggerMatch.ts#scheduleTriggerMatch": "matches event triggers, which start new sessions",
  "dispatch.ts#startSessionAsComposer": "starts a new session for a trigger",
  "handoff.ts#moveSeatToContinuation": "a role's seat moving to a handoff's continuation; deletes only the old seat's anchor, owner and triage rows, which the server made",
  "lib/answererInbox.ts#putInAnswerersInbox": "adds the answerer's own owner row after an answer in their own words; it never removes one, and the walk reaches a removal only through the shared owners writer (writeOwnersChange)",
  "lib/issueProviders/kaneoSweep.ts#sweepMissing": "the pull side's sweep of issues gone from a Kaneo board, run after a full pull; the walk reaches it from every push through the adapter table, and what it deletes the tracker removed, not a client action",
};

/** Delete sites (file#function) that remove server-derived or bookkeeping rows no client action creates by id. */
const INCIDENTAL_DELETES: Record<string, string> = {
  "liveSearch.ts#reindex": "live_search index row, rebuilt from the doc",
  "callStage.ts#writePin": "oldest call_stage_pins row evicted past the cap when a pin is written",
  "changes.ts#syncStoryInputs": "change_story_inputs, derived from a change story",
  "changes.ts#pruneDay": "change_stories derived rows for a day",
  "lib/changesDirty.ts#claimDirtyDay": "changes dirty-day work queue",
  "lib/changesDirty.ts#finishDirtyDay": "changes dirty-day work queue",
  "lib/changesDirty.ts#withdrawNarrowedInputs": "change_story_inputs, derived",
  "transcripts.ts#syncAgentFeeds": "call_agent_feeds, derived from a transcript's routes",
  "threadReads.ts#dropThreadRead": "per-viewer thread read marker",
  "subagentFleet.ts#freeSlot": "subagent_slots row, the server's own count of a running worker; no client creates one",
  "subagentFleet.ts#releaseSubagentSlot": "subagent_slots row, the server's own count of a running worker; no client creates one",
  "lib/replayTallies.ts#applyVec": "replay tally rows",
  "lib/optOutMoments.ts#purgeReplayMoments": "the moment, judge runs and agent reviews the server made from a recording an opted-out person left (ingest.purgeRecordingMoments, scheduled by the ingest door); no client creates them by id",
  "lib/decisionInbox.ts#syncDecisionInbox": "decision_inbox fan-out rows, derived from who a decision waits on",
  "lib/prWakeBatch.ts#wakeSession": "a watched_pull_requests row whose trigger is spent; the owner's machine wrote it, no client creates one",
  "lib/prWakeUnread.ts#dropSpentWatch": "a watched_pull_requests row whose trigger ended and was not a kill; the owner's machine wrote it, no client creates one",
  "lib/prSessions.ts#syncPullRequestSessions": "pull_request_sessions, derived from a PR's linked sessions",
  "lib/secretApprovals.ts#settleSecretApproval": "pending secret approval rows withdrawn with their decision",
  "lib/secretAccessAsks.ts#settleAccessAsk": "a secret access ask row, closed with the decision that answered it",
  "lib/usageDaily.ts#foldUsage": "usage rollup rows",
  "lib/groupWrite.ts#upsertGroup": "event group tallies",
  "lib/groupWrite.ts#appendSamples": "event group samples past the cap",
  "ingest.ts#flushGroupTally": "event group tallies",
  "sessionNarratives.ts#writeWhenDue": "session_narrative_records, the overview writer's own notes, dropped when messages they came from are gone; no client reads or creates them",
  "searchMirror.ts#dropMirroredMessage": "search mirror copy of a message",
  "hostedReplay.ts#syncRecord": "hosted replay record, rewritten",
  "fileChangeBodies.ts#deleteFileChange": "file change body blobs",
  "messages.ts#materializeFileChanges": "duplicate file change rows",
  "messages.ts#supersedeApiErrorBanners": "superseded API error banner messages",
  "callScribe.ts#release": "internal transcription worker lease for a call",
  "callChat.ts#mirrorAgentTurn": "call chat feed mirror row",
  "assistant/turns.ts#leaseTurn": "hosted turn lease",
  "lib/accessKeys.ts#dropDeadHeldRows": "a dead managed_sessions heartbeat row the reaper kept while its session was temporary, dropped when the session turns permanent; a daemon's row, no client creates one",
  "pushRouter.ts#performPushFlush": "push queue",
  "pushRouter.ts#recordRoutedPush": "push routing log",
  "notifications.ts#performIdleDigestFlush": "idle digest queue",
  "lib/sessionNotify.ts#dialogAlertStands": "dialog_alerts rows, the server's own note of whom a terminal dialog's alert covers, swept once their session is past it; no client reads or creates them",
  "sessionWatch.ts#performWatchedActivityFlush": "watched activity queue",
  "lib/blockedTold.ts#forgetBlockedAsk": "the server's own bell row and queued push for a blocked session's question, dropped once it is answered, withdrawn or somebody else's; no client creates them",
  "lib/blockedTold.ts#settleBlockedAsk": "the same rows, when the session goes on before its push went out",
  "lib/blockedPush.ts#announceBlocked": "the same bell row, replaced by the session's next question",
  "lib/docBody.ts#rewriteCollab": "doc_deltas/doc_snapshots collab history, rewritten when a doc body is replaced",
  "lib/metricPoints.ts#recountHours": "metric hour rollups, recounted",
  "callRecordings.ts#dropUnrecorded": "recording loop bookkeeping",
  "lib/callRecordingRuns.ts#forgetRecordingOutage": "recording outage marker",
  "conversations.ts#setConvGitDiff": "a conversation's git diff snapshot, replaced",
  "chat.ts#dropQueuedAnchorWake": "queued anchor wake",
  "chat.ts#cancelChatPushes": "pending chat push rows cancelled when a channel is read",
  "voiceprints.ts#addSamples": "voiceprint samples past the cap",
  "callRecordings.ts#beginLook": "recording loop bookkeeping",
  "callRecordings.ts#endLoop": "recording loop bookkeeping",
  "calls.ts#sweepKnocks": "stale room knocks",
  "sessionOwners.ts#addSessionTeamOwnerRow": "duplicate team owner rows dropped while one is written",
};


/** One action's own path to a delete site that removes nothing older than the action itself. */
const ACTION_SITE_EXEMPTIONS: Record<string, Record<string, string>> = {
  createSession: {
    "sessionOwners.ts#removeSessionOwnerRow": "a new team session drops the creator owner row it inserted in the same transaction",
    "sessionOwners.ts#removeSessionTeamOwnerRow": "setSessionOwnerRows' replaceTeam branch, which createSession never takes",
    "lib/viewerTriage.ts#dropViewerTriage": "reached only through that same unused branch",
  },
};

// ── static walk ───────────────────────────────────────────────────────────

type Decl = { file: string; name: string; node: ts.Node };
type Site = { at: string; fn: string };
type Edges = { targets: Set<string>; sites: Site[] };

function listFiles(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n === "_generated" || n.startsWith("__") || n === "node_modules") continue;
      listFiles(p, out);
    } else if (n.endsWith(".ts") && !n.endsWith(".d.ts") && !n.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

function resolveModule(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  for (const c of [`${base}.ts`, join(base, "index.ts")]) if (existsSync(c)) return c;
  return null;
}

const TOMBSTONE_FIELDS = new Set(["deleted_at", "removed_at", "archived_at"]);

export function buildDeleteWalk(root: string, extraSources: Record<string, string> = {}) {
  const decls = new Map<string, Decl>();
  const imports = new Map<string, Map<string, { file: string; name: string }>>();
  const reexports = new Map<string, Array<{ file: string; from?: string; as?: string; star?: boolean }>>();
  const rel = (f: string) => relative(root, f);
  const dispatchFile = join(root, "dispatch.ts");

  // SIDE_EFFECTS literals to register handler by handler once every file is
  // read: the table itself and each table it spreads in from another module
  // (`...SETTINGS_SIDE_EFFECTS` from dispatchSettings.ts).
  const sideEffectTables: Array<{ file: string; table: ts.ObjectLiteralExpression }> = [];

  const sources = new Map<string, string>();
  for (const f of listFiles(root)) sources.set(f, readFileSync(f, "utf8"));
  for (const [f, text] of Object.entries(extraSources)) sources.set(join(root, f), text);

  for (const [f, text] of sources) {
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
    const imp = new Map<string, { file: string; name: string }>();
    const rex: Array<{ file: string; from?: string; as?: string; star?: boolean }> = [];
    imports.set(f, imp);
    reexports.set(f, rex);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && !st.importClause?.isTypeOnly) {
        const mod = resolveModule(f, (st.moduleSpecifier as ts.StringLiteral).text);
        if (!mod) continue;
        const nb = st.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) imp.set(el.name.text, { file: mod, name: (el.propertyName ?? el.name).text });
        if (nb && ts.isNamespaceImport(nb)) imp.set(nb.name.text, { file: mod, name: "*" });
        if (st.importClause?.name) imp.set(st.importClause.name.text, { file: mod, name: "default" });
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier) {
        const mod = resolveModule(f, (st.moduleSpecifier as ts.StringLiteral).text);
        if (!mod) continue;
        if (!st.exportClause) rex.push({ file: mod, star: true });
        else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) rex.push({ file: mod, from: (el.propertyName ?? el.name).text, as: el.name.text });
        }
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
        decls.set(`${f}#${st.name.text}`, { file: f, name: st.name.text, node: st });
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) continue;
          decls.set(`${f}#${d.name.text}`, { file: f, name: d.name.text, node: d.initializer });
          // Each dispatch side effect is its own node, so one handler's reach is its own.
          if (f === dispatchFile && d.name.text === "SIDE_EFFECTS" && ts.isObjectLiteralExpression(d.initializer)) {
            sideEffectTables.push({ file: f, table: d.initializer });
          }
        }
      }
    }
  }

  function resolveExport(file: string, name: string, seen = new Set<string>()): string | null {
    const k = `${file}#${name}`;
    if (seen.has(k)) return null;
    seen.add(k);
    if (decls.has(k)) return k;
    for (const r of reexports.get(file) ?? []) {
      if (r.star) {
        const x = resolveExport(r.file, name, seen);
        if (x) return x;
      } else if (r.as === name) return resolveExport(r.file, r.from!, seen);
    }
    const im = imports.get(file)?.get(name);
    if (im && im.name !== "*") return resolveExport(im.file, im.name, seen);
    return null;
  }

  function resolveLocal(file: string, name: string): string | null {
    if (decls.has(`${file}#${name}`)) return `${file}#${name}`;
    const im = imports.get(file)?.get(name);
    return im && im.name !== "*" ? resolveExport(im.file, im.name) : null;
  }

  // Each dispatch side effect is its own node, so one handler's reach is its
  // own. A handler spread in from another module keeps that module as its
  // file, so the names inside it resolve where it was written.
  const unwrapTable = (e: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    return e;
  };
  const seenTables = new Set<ts.Node>();
  while (sideEffectTables.length) {
    const { file, table } = sideEffectTables.shift()!;
    if (seenTables.has(table)) continue;
    seenTables.add(table);
    for (const p of table.properties) {
      if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
        const name = `SIDE_EFFECTS.${p.name.text}`;
        decls.set(`${dispatchFile}#${name}`, { file, name, node: ts.isPropertyAssignment(p) ? p.initializer : p });
      } else if (ts.isSpreadAssignment(p) && ts.isIdentifier(unwrapTable(p.expression))) {
        const target = resolveLocal(file, (unwrapTable(p.expression) as ts.Identifier).text);
        const spread = target ? decls.get(target) : undefined;
        const literal = spread ? unwrapTable(spread.node as ts.Expression) : undefined;
        if (spread && literal && ts.isObjectLiteralExpression(literal)) sideEffectTables.push({ file: spread.file, table: literal });
        else throw new Error(`deleteActions guard: cannot follow ...${p.expression.getText()} in ${rel(file)}'s SIDE_EFFECTS`);
      }
    }
  }

  const unwrap = (e: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    return e;
  };
  const chain = (e: ts.Expression): string[] | null => {
    const parts: string[] = [];
    e = unwrap(e);
    while (ts.isPropertyAccessExpression(e)) {
      parts.unshift(e.name.text);
      e = unwrap(e.expression);
    }
    if (!ts.isIdentifier(e)) return null;
    parts.unshift(e.text);
    return parts;
  };

  // A wrapper's forwarding `delete` method: `async delete(id) { … db.delete(id) }`.
  const insideForwardingDelete = (n: ts.Node): boolean => {
    for (let p = n.parent; p; p = p.parent) {
      if ((ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p)) && p.name.getText() === "delete") return true;
    }
    return false;
  };
  const isNameOf = (n: ts.Identifier): boolean => {
    const p = n.parent as any;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
    if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)) && p.name === n) return true;
    if ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === n) return true;
    if (ts.isBindingElement(p) && p.propertyName === n) return true;
    return false;
  };

  function edgesOf(decl: Decl): Edges {
    const { file, node } = decl;
    const targets = new Set<string>();
    const sites: Site[] = [];
    const sf = node.getSourceFile();
    const fn = `${rel(file)}#${decl.name.replace(/^SIDE_EFFECTS\./, "dispatch:")}`;
    const at = (n: ts.Node) => `${rel(file)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return;
      if (ts.isCallExpression(n)) {
        const callee = unwrap(n.expression);
        if (ts.isPropertyAccessExpression(callee)) {
          const recv = callee.expression.getText(sf);
          const isDb = /(^|\.)(db|writer)$/.test(recv);
          if (isDb && callee.name.text === "delete" && !insideForwardingDelete(n)) sites.push({ at: at(n), fn });
          if (isDb && callee.name.text === "patch") {
            const value = n.arguments[1] && unwrap(n.arguments[1]);
            if (value && ts.isObjectLiteralExpression(value)) {
              const tomb = value.properties.some((p) =>
                ts.isPropertyAssignment(p) && TOMBSTONE_FIELDS.has(p.name.getText(sf))
                && !["undefined", "null", "false"].includes(p.initializer.getText(sf)));
              if (tomb) sites.push({ at: at(n), fn });
            }
          }
        }
      }
      if (ts.isPropertyAccessExpression(n) && !ts.isPropertyAccessExpression(n.parent)) {
        const parts = chain(n);
        if (parts && (parts[0] === "api" || parts[0] === "internal") && parts.length >= 3) {
          const mod = resolveModule(join(root, "x.ts"), `./${parts.slice(1, -1).join("/")}`);
          const t = mod && resolveExport(mod, parts[parts.length - 1]);
          if (t) targets.add(t);
        } else if (parts && parts.length >= 2) {
          const im = imports.get(file)?.get(parts[0]);
          if (im?.name === "*") {
            const t = resolveExport(im.file, parts[1]);
            if (t) targets.add(t);
          }
          if (file === dispatchFile && parts[0] === "SIDE_EFFECTS" && decls.has(`${file}#SIDE_EFFECTS.${parts[1]}`)) {
            targets.add(`${file}#SIDE_EFFECTS.${parts[1]}`);
          }
        }
      }
      if (ts.isIdentifier(n) && !isNameOf(n)) {
        const t = resolveLocal(file, n.text);
        if (t) targets.add(t);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return { targets, sites };
  }

  const cache = new Map<string, Edges>();
  const edges = (k: string): Edges => {
    let e = cache.get(k);
    if (!e) cache.set(k, (e = edgesOf(decls.get(k)!)));
    return e;
  };
  const key = (k: string) => `${rel(k.split("#")[0])}#${k.split("#")[1]}`;
  // functions.ts wraps every mutation definition (its db wrappers forward every
  // write); the whole SIDE_EFFECTS table and the dispatch mutation stand for
  // "any action" and are reached per entry instead.
  const skip = (k: string) => {
    const r = key(k);
    return r.startsWith("functions.ts#") || r === "dispatch.ts#SIDE_EFFECTS" || r === "dispatch.ts#dispatch" || r in DELIVERY_BOUNDARIES;
  };

  /** Every delete site a declaration reaches, with one call path to each. */
  function reach(start: string): Map<string, { site: Site; path: string[] }> {
    const found = new Map<string, { site: Site; path: string[] }>();
    const prev = new Map<string, string | null>([[start, null]]);
    const queue = [start];
    while (queue.length) {
      const k = queue.shift()!;
      for (const site of edges(k).sites) {
        if (found.has(site.at)) continue;
        const path: string[] = [];
        for (let c: string | null = k; c; c = prev.get(c) ?? null) path.unshift(key(c));
        found.set(site.at, { site, path });
      }
      for (const t of edges(k).targets) {
        if (prev.has(t) || skip(t)) continue;
        prev.set(t, k);
        queue.push(t);
      }
    }
    return found;
  }

  const sideEffects = [...decls.keys()].filter((k) => k.startsWith(`${dispatchFile}#SIDE_EFFECTS.`));
  const fnExists = (ref: string) => decls.has(join(root, ref.split("#")[0]) + "#" + ref.split("#")[1]);
  const handlerOf = (action: string) => decls.get(`${dispatchFile}#SIDE_EFFECTS.${action}`)?.node;
  return { sideEffects, reach, key, fnExists, dispatchFile, handlerOf };
}

/** Each dispatch action whose handler reaches a delete of its own, with the first such path. */
export function deletingActions(root: string, extraSources?: Record<string, string>) {
  const walk = buildDeleteWalk(root, extraSources);
  const out = new Map<string, string[]>();
  for (const k of walk.sideEffects) {
    const action = k.split("#SIDE_EFFECTS.")[1];
    const exempt = ACTION_SITE_EXEMPTIONS[action] ?? {};
    const own = [...walk.reach(k).values()].filter(({ site }) => !(site.fn in INCIDENTAL_DELETES) && !(site.fn in exempt));
    if (own.length) {
      out.set(action, own.map(({ site, path }) => `${site.at} via ${path.join(" > ")}`));
    }
  }
  return { out, walk };
}

describe("DELETE_ACTIONS", () => {
  const { out, walk } = deletingActions(CONVEX);

  const lists: Array<[string, Set<string>]> = [
    ["DELETE_ACTIONS", new Set(DELETE_ACTIONS)],
    ["OTHER_ROW_DELETES", new Set(Object.keys(OTHER_ROW_DELETES))],
    ["UNORDERED_DELETES", new Set(Object.keys(UNORDERED_DELETES))],
  ];

  test("classifies every dispatch action whose server write deletes a row, once, and nothing else", () => {
    const missing = [...out.keys()].filter((a) => !lists.some(([, l]) => l.has(a))).sort()
      .map((a) => `${a}: ${out.get(a)![0]}`);
    const extra = lists.flatMap(([name, l]) => [...l].filter((a) => !out.has(a)).map((a) => `${name}: ${a}`)).sort();
    const twice = [...out.keys()].filter((a) => lists.filter(([, l]) => l.has(a)).length > 1).sort();
    expect({ missing, extra, twice }).toEqual({ missing: [], extra: [], twice: [] });
  });

  test("a declared delete reads the args that name its rows", () => {
    // The walk cannot tell which deleted row an arg names; it checks that the
    // handler takes its args (or the receipt result that carries the id), so a
    // declared action with nothing to wait on fails. Which arg names which row
    // is reviewed per entry in mutativeMiddleware.ts.
    const argless = [...DELETE_ACTIONS].filter((a) => {
      const h = walk.handlerOf(a);
      if (!h || !(ts.isArrowFunction(h) || ts.isFunctionExpression(h) || ts.isMethodDeclaration(h))) return true;
      const used = (p?: ts.ParameterDeclaration) => !!p && !(ts.isIdentifier(p.name) && p.name.text.startsWith("_"));
      return !used(h.parameters[2]) && !used(h.parameters[3]);
    });
    expect(argless).toEqual([]);
  });

  test("the walk finds the dispatch table and every exemption still names a function", () => {
    expect(walk.sideEffects.length).toBeGreaterThan(300);
    const named = [
      ...Object.keys(DELIVERY_BOUNDARIES),
      ...Object.keys(INCIDENTAL_DELETES),
      ...Object.values(ACTION_SITE_EXEMPTIONS).flatMap((m) => Object.keys(m)),
    ];
    const stale = named.filter((r) => !walk.fnExists(r));
    expect(stale).toEqual([]);
  });

  test("the generic patch rail deletes no row of its own", () => {
    // applyPatches runs for every action that carries row patches; a delete
    // there would make every such action a delete action.
    const own = [...walk.reach(`${walk.dispatchFile}#applyPatches`).values()]
      .filter(({ site }) => !(site.fn in INCIDENTAL_DELETES))
      .map(({ site, path }) => `${site.at} via ${path.join(" > ")}`);
    expect(own).toEqual([]);
  });

  test("a newly registered side effect that deletes fails the guard until declared", () => {
    const dispatch = readFileSync(join(CONVEX, "dispatch.ts"), "utf8").replace(
      "const SIDE_EFFECTS: Record<string, HandlerFn> = {",
      "const SIDE_EFFECTS: Record<string, HandlerFn> = {\n  __guardProbeDelete: async (ctx: any, _u: any, [id]: [string]) => { await ctx.db.delete(id); },",
    );
    const { out: probed } = deletingActions(CONVEX, { "dispatch.ts": dispatch });
    expect(probed.has("__guardProbeDelete")).toBe(true);
    expect(DELETE_ACTIONS.has("__guardProbeDelete")).toBe(false);
  }, 30_000); // a second walk of the whole convex tree

  test("a deleting side effect spread into SIDE_EFFECTS from another module fails the guard until declared", () => {
    const settings = readFileSync(join(CONVEX, "dispatchSettings.ts"), "utf8");
    const opener = settings.match(/export const SETTINGS_SIDE_EFFECTS[^\n]*= \{/)?.[0];
    expect(opener).toBeTruthy();
    const probedSettings = settings.replace(opener!, `${opener}\n  __guardProbeSpreadDelete: async (ctx: any, _u: any, [id]: [string]) => { await ctx.db.delete(id); },`);
    const { out: probed } = deletingActions(CONVEX, { "dispatchSettings.ts": probedSettings });
    expect(probed.has("__guardProbeSpreadDelete")).toBe(true);
    expect(DELETE_ACTIONS.has("__guardProbeSpreadDelete")).toBe(false);
  }, 30_000); // a second walk of the whole convex tree
});
