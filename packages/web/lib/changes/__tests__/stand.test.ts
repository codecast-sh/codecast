/** Where a change stands as the list, the Track and the target tiles all read it (docs/architecture/changes.md CH13). */
import { describe, expect, test } from "bun:test";
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import { CHANGE_NOW as now, changeAnswer, checkingRun } from "../../../test-helpers/codeChanges";
import type { RepoChange } from "../../../hooks/useChangesOf";
import type { ChangeKind, ChangeStatus } from "../../deploys/status";
import type { DeployTargetRow, TeamDeployRow } from "../../deploys/targets";
import { recordRow } from "../joinRecords";
import { changeLifecycle } from "../lifecycle";
import { groupList, listGroupOf } from "../listGroups";
import type { CodeChangeView } from "../record";
import { landTurn, placeOfChange, withStand, type Asked } from "../stand";
import { inTarget, projectTiles, targetTiles } from "../targetStrip";
import { trackColumns } from "../trackColumns";

const MIN = 60_000;
const one = (c: CodeChangeView): RepoChange => { const r = recordRow(c, { changes: [c], reader: { id: "u_me" } }, true); return { ...r, lifecycle: changeLifecycle(r.facts) }; };
const status = (kind: ChangeKind, over: Partial<ChangeStatus> = {}): ChangeStatus => ({ kind, state: { word: "x", tone: "muted" }, why: null, owner: null, next: "Goes on", since: now - MIN, ...over });
const checking = (n = 1) => one(changeAnswer(n, { runs: [checkingRun(`r${n}`)] }));
const stood = (c: RepoChange, s: ChangeStatus) => withStand(c, { status: s, live: null });
const says = (c: RepoChange) => [c.lifecycle.now.word, c.lifecycle.now.tone, listGroupOf(c, now)];
const reach = (...targets: Array<[string, string]>) => ({ state: "going_out", sha: null, targets: targets.map(([target, state]) => ({ target, state, deploy: null, now: null })) }) as never;
const landed = (n: number, ...targets: Array<[string, string]>) => one(changeAnswer(n, { landed_at: now - MIN, landed_sha: `fee1dead0${n}`, deploys: true, reach: reach(...targets), reach_read: "read" }));

describe("what signs of life say of a change", () => {
  test("a run nothing will wake needs someone, and one still moving keeps its own word", () => {
    expect(says(checking())).toEqual(["checking", "yellow", "check"]);
    expect(says(stood(checking(), status("moving")))).toEqual(["checking", "yellow", "check"]);
    expect(says(stood(checking(), status("stalled")))).toEqual(["stalled", "orange", "you"]);
  });

  test("an account limit lifts by itself, a hold folds away, a person's turn is theirs, and silence claims no motion", () => {
    expect(says(stood(checking(), status("limit")))).toEqual(["account limit", "orange", "check"]);
    expect(says(stood(checking(), status("held")))).toEqual(["on hold", "muted", "parked"]);
    expect(says(stood(checking(), status("person")))).toEqual(["asks a person", "muted", "you"]);
    expect(says(stood(checking(), status("unknown")))).toEqual(["checking", "muted", "check"]);
    // Until its signs are read, what the facts say stands.
    expect(says(stood(checking(), status("reading")))).toEqual(["checking", "yellow", "check"]);
  });

  test("a question names whom it asks, the reader's own first, and lets go once answered", () => {
    const asks = (n: number, asked: Asked) => withStand(checking(n), { status: status("person"), live: null, asked });
    const [theirs, mine] = [asks(1, { decision: "sd-1", who: "Dana", mine: false }), asks(2, { decision: "sd-2", who: "Ana", mine: true })];
    expect([says(theirs), says(mine)]).toEqual([["asks Dana", "muted", "you"], ["asks you", "blue", "you"]]);
    expect(groupList([theirs, mine], now)[0].changes.map((c) => c.stand!.decision)).toEqual(["sd-2", "sd-1"]);
    const over = asks(3, { decision: "sd-3", who: "Ana", mine: true, over: true });
    expect([says(over), over.stand!.decision]).toEqual([["checking", "yellow", "check"], undefined]);
  });

  test("what a run is at decides the group even when the facts already say it", () => {
    const stoppedBy = one(changeAnswer(1, { runs: [checkingRun("r1", { status: "cancelled" })] }));
    expect(listGroupOf(stood(stoppedBy, status("held")), now)).toBe("parked");
    const c = checking();
    const asks = { ...c, lifecycle: { ...c.lifecycle, now: { ...c.lifecycle.now, state: "waiting" as const, word: "asks Dana", tone: "muted" as const } } };
    expect(listGroupOf(stood(asks, status("person")), now)).toBe("you");
  });

  test("the queue's word puts a change in line, or landing while CI has it", () => {
    const third = stood(checking(), status("line", { place: 3 }));
    expect([...says(third), third.lifecycle.now.detail, landTurn(third)]).toEqual(["in line", "muted", "land", "3rd", 3]);
    expect(third.lifecycle.stages.find((s) => s.id === "check")!.state).toBe("done");
    const now_ = stood(checking(), status("line", { place: 1, state: { word: "In CI to land", tone: "yellow" } }));
    expect([...says(now_), landTurn(now_)]).toEqual(["landing", "yellow", "land", 1]);
    const second = stood(checking(), status("line", { place: 2, state: { word: "In CI to land", tone: "yellow" } }));
    expect([second.lifecycle.now.word, landTurn(second)]).toEqual(["landing", 2]);
    // One landing with no line read claims no turn.
    expect(landTurn(stood(checking(), status("line", { state: { word: "In CI to land", tone: "yellow" } })))).toBeNull();
  });

  test("a change on main is past what its run can say", () => {
    const c = landed(1, ["web", "going_out"]);
    expect(stood(c, status("stalled"))).toBe(c);
  });
});

describe("one set of changes, two views", () => {
  const rows = [
    stood(checking(1), status("line", { place: 2 })),
    stood(checking(2), status("line", { place: 1, state: { word: "In CI to land", tone: "yellow" } })),
    stood(checking(3), status("line", { place: 3 })),
    stood(checking(4), status("stalled")),
    checking(5),
    landed(6, ["web", "going_out"], ["cli", "live"]),
  ];
  const groups = groupList(rows, now);
  const ids = (cs: ReadonlyArray<RepoChange>) => cs.map((c) => c.record!.short_id);

  test("what lands is listed in its turn", () => {
    expect(ids(groups.find((g) => g.id === "land")!.changes)).toEqual(["chg-2", "chg-1", "chg-3"]);
  });

  test("the Track holds every change the open groups do, once, with what waits on someone first", () => {
    const columns = trackColumns(groups);
    expect(columns.map((c) => [c.id, ids(c.changes), c.stuck])).toEqual([
      ["check", ["chg-4", "chg-5"], 1],
      ["land", ["chg-2", "chg-1", "chg-3"], 0],
      ["deploy", ["chg-6"], 0],
    ]);
    expect(placeOfChange(rows[5]!)).toBe("deploy");
  });
});

describe("where the code runs", () => {
  const commit = (sha: string, at: number) => ({ sha, subject: sha, at, main_at: at, author: "a", tasks: [], session: null, branch: null, ci: "passed" });
  const target = (name: string, shas: string[] = [], repository = "acme/app") => ({
    _id: `${repository}#${name}`, workspace: "team:t", repository, name, runs: "here", policy: "auto",
    queue: { known: true, truncated: false, commits: shas.length, shown: shas.length, untouched: 0, head_sha: shas[0] ?? null, head_ci: "passed", groups: [{ key: "none", session: null, ci: "passed", commits: shas.map((s, i) => commit(s, now - i * MIN)) }] },
  }) as unknown as DeployTargetRow;
  const deploy = (t: string, over: Partial<TeamDeployRow>) => ({ _id: `${t}-${over.short_id ?? over.status}`, workspace: "team:t", target: t, repository: "acme/app", short_id: "dp-1", status: "live", action: "deploy", sha: "0000000a", commits: 1, sessions: [], created_at: now - 60 * MIN, live_at: now - 58 * MIN, finished_at: null, ...over }) as unknown as TeamDeployRow;
  const tiles = (targets: DeployTargetRow[], deploys: TeamDeployRow[], productions: object[] = []) => targetTiles({ targets, deploys, productions: productions as never, now });

  test("a tile says what goes out, what waits behind it, and keeps its place by name", () => {
    const open = deploy("web", { short_id: "dp-2", status: "running", sha: "bbbbbbb2", created_at: now - MIN, live_at: null });
    const got = tiles([target("web", ["ccccccc3", "bbbbbbb2", "aaaaaaa1"]), target("cli", ["ccccccc3"]), target("backend")], [deploy("web", {}), open, deploy("cli", {}), deploy("backend", {})]);
    expect(got.map((x) => [x.name, x.tone, x.going, x.waiting])).toEqual([["backend", "live", undefined, 0], ["cli", "waiting", undefined, 1], ["web", "going", 2, 1]]);
    expect(got[2]!.href).toBe("/deploys?target=web");
  });

  test("a pause speaks before the deploy it holds, and two repositories' tiles name theirs", () => {
    const got = tiles([target("web", ["ccccccc3"]), target("web", [], "acme/site")], [deploy("web", {})], [{ workspace: "team:t", repository: "acme/app", pause: { by: "Dana" } }]);
    expect(got.map((x) => [x.key, x.repository, x.tone, x.paused_by])).toEqual([["acme/app#web", "app", "paused", "Dana"], ["acme/site#web", "site", "unknown", null]]);
    // A queue nobody read counts nothing, so its tile cannot say up to date.
    const unread = { ...target("web"), queue: { ...target("web").queue, known: false } } as DeployTargetRow;
    expect(tiles([unread], [deploy("web", {})]).map((x) => [x.tone, x.waiting, x.unread])).toEqual([["live", null, "failed"]]);
    const reading = { ...unread, queue: { ...unread.queue, reading: true } } as DeployTargetRow;
    const recorded = { ...unread, record_only: true } as DeployTargetRow;
    expect([reading, recorded].map((x) => tiles([x], [deploy("web", {})])[0].unread)).toEqual(["reading", undefined]);
  });

  test("a deploy asked for with no commit yet is said, over the live one, and is not called going out", () => {
    const asked = deploy("web", { short_id: "dp-9", status: "requested", sha: null, created_at: now - MIN, live_at: null });
    const [x] = tiles([target("web")], [asked, deploy("web", {})]);
    expect([x.tone, x.going, x.waiting]).toEqual(["asked", undefined, 0]);
    const project = { key: "site", name: "site", repository: "acme/app", tone: "going", targets: [target("web")] } as never;
    expect(projectTiles([project], [asked, deploy("web", {})], now)[0].tone).toBe("asked");
  });

  test("a target goes by the name people see, and the team's plumbing is one tile where a failed one speaks", () => {
    const shown = { ...target("production"), label: "backend", about: "Database and API" } as DeployTargetRow;
    const [a, b] = ["a-sign", "b-index"].map((n) => ({ ...target(n), internal: true }) as DeployTargetRow);
    const all = tiles([a, target("web"), b, shown], [deploy("b-index", { status: "failed", live_at: null })]);
    expect(all.map((x) => [x.key, x.name, x.tone, x.about ?? null])).toEqual([
      ["production", "backend", "unknown", "Database and API"], ["web", "web", "unknown", null], ["internal", "b-index", "failed", "a-sign, b-index"],
    ]);
    expect(all[2].href).toBe("/deploys?target=b-index");
  });

  test("a picked target keeps what goes there or runs there, and nothing whose way is not known", () => {
    const [cli, web] = tiles([target("web"), target("cli")], []);
    const c = landed(1, ["web", "going_out"], ["cli", "live"]);
    expect([inTarget(c, web!), inTarget(c, cli!), inTarget(c, null)]).toEqual([true, true, true]);
    expect(inTarget(landed(2, ["web", "live"]), cli!)).toBe(false);
    expect(inTarget(checking(), web!)).toBe(false);
  });
});
