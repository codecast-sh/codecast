// A pull request one person's machine watches through gh, in a repository the App does not serve (S7).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { PICKUP_GRACE_MS } from "./lib/prWakeRetry";
import { unheardWake } from "./lib/prWakeUnread";
import { LIMITS } from "./lib/watchedPrReport";
import { REPO, appServes, note, pageCommentWebhook, read, world } from "./watchedPr.testkit";

setDefaultTimeout(120_000);

describe("turning it on", () => {
  test("a row of its own is made for the person, with their workspace and no team, and the session shepherds it", async () => {
    const w = await world();
    const out = await w.on("ada");
    expect(out.pull_request).toMatchObject({ repository: REPO, number: 7, enabled: true, wakes: "work", session_short_id: "jx7ada" });
    const [row] = await w.rows();
    expect(row).toMatchObject({ workspace: `user:${w.ids.ada.user_id}`, shepherd_enabled: true, shepherd_conversation_id: w.ids.ada.conversation });
    expect(row.team_id).toBeUndefined();
    expect((await w.trigger("ada")).title).toBe("Shepherd Fix the retry path");
  });

  test("a pull request that is over is refused, and nothing is made", async () => {
    const w = await world();
    await expect(w.on("ada", { read: read({ state: "merged" }) })).rejects.toThrow(/already merged/);
    expect(await w.rows()).toHaveLength(0);
  });

  test("a session that is not the person's own is refused, and nothing is made", async () => {
    const w = await world();
    await expect(w.on("ada", { session: "jx7bo" })).rejects.toThrow(/No session of yours/);
    expect(await w.rows()).toHaveLength(0);
  });

  test("what was on the pull request before it was turned on wakes nothing, however many comments it had", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1), note(2), note(3, { kind: "review", review_state: "changes_requested" })] });
    await w.look("ada", { notes: [note(1), note(2), note(3, { kind: "review", review_state: "changes_requested" })] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count ?? 0).toBe(0);
    expect((await w.trigger("ada")).run_at).toBeUndefined();
  });
});

describe("a report", () => {
  test("a comment older than everything counted, which a deletion or a shorter look lets in, is not news", async () => {
    const w = await world();
    await w.on("ada", { wakes: "everything", notes: [note(50), note(51)] });
    await w.look("ada", { notes: [note(3), note(4, { kind: "review", review_state: "changes_requested" }), note(51)] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count ?? 0).toBe(0);
    expect((await w.row("ada")).notes).toHaveLength(2);
    // An edit of such a comment is an edit, not a new comment.
    await w.look("ada", { read_at: 6_001, notes: [note(3, { edited_at: 90_000 })] });
    expect((await w.row("ada")).shepherd_pending_reasons).toEqual(["words_edited"]);
  });

  test("a comment written after it was turned on wakes the session once, with its author and words fenced in the briefing", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1)] });
    await w.look("ada", { notes: [note(1), note(2)] });
    await w.settle("ada");
    const row = await w.row("ada");
    expect(row).toMatchObject({ shepherd_last_wake_reason: "issue_comment_created", shepherd_wake_count: 1 });
    const prompt = (await w.trigger("ada")).prompt as string;
    expect(prompt).toContain("please look at 2");
    expect(prompt).toContain('GitHub pull request comment by @dave (author_association MEMBER)');
  });
});

describe("who may wake it", () => {
  test("a person without a role on the repository is stored and wakes nobody: there is no team to count them in", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { notes: [note(2, { author_association: "CONTRIBUTOR" }), note(3, { author_association: "NONE" })] });
    await w.settle("ada");
    expect((await w.row("ada")).notes).toHaveLength(2);
    expect((await w.row("ada")).shepherd_pending_reasons ?? []).toEqual([]);
    expect((await w.trigger("ada")).run_at).toBeUndefined();
  });

  test("the pull request's author, a bot, and the session's own owner never wake it", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { notes: [
      note(2, { author_login: "carol", author_id: "300" }),
      note(3, { author_login: "ci-bot[bot]", author_type: "Bot" }),
      note(4, { author_login: "Ada", author_id: "300", author_type: "User" }),
    ] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count ?? 0).toBe(0);
  });

  test("what the machine's own gh account wrote is the session's, though the person never linked GitHub", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.ada.user_id, { github_username: undefined, github_id: undefined }));
    const mine = read({ reader_login: "ada-gh", reader_id: "900" });
    await w.on("ada", { read: mine });
    await w.look("ada", { read: mine, notes: [note(2, { author_login: "Ada-GH", author_id: "900" })] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count ?? 0).toBe(0);
    // A teammate still does, during a run as well, and a thread the account answered last is not listed.
    await w.look("ada", { read: mine, read_at: 6_001, notes: [
      note(3), note(20, { kind: "line", file_path: "a.ts", body: "why this?" }), note(21, { kind: "line", file_path: "a.ts", in_reply_to_id: 20, author_login: "ada-gh", author_id: "900", body: "done" }),
    ] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
    const prompt = (await w.trigger("ada")).prompt as string;
    expect(prompt).toContain("please look at 3");
    expect(prompt).not.toContain("why this?");
    // A look whose gh did not name itself does not forget the account.
    await w.look("ada", { read_at: 6_002, read: read({ title: "Renamed" }) });
    expect(await w.row("ada")).toMatchObject({ title: "Renamed", readers: [{ login: "ada-gh", id: "900" }] });
  });

  test("two machines signed in to different gh accounts: the words of either are the session's, whichever looked last", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.ada.user_id, { github_username: undefined, github_id: undefined }));
    await w.on("ada", { read: read({ reader_login: "ada-work", reader_id: "901" }) });
    await w.look("ada", { read: read({ reader_login: "ada-home", reader_id: "902" }) });
    await w.look("ada", { read_at: 6_001, read: read({ reader_login: "ada-home", reader_id: "902" }), notes: [note(2, { author_login: "ada-work", author_id: "901" }), note(3, { author_login: "ada-home", author_id: "902" })] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count ?? 0).toBe(0);
    // A renamed account takes its old place, and the list has an end.
    await w.look("ada", { read_at: 6_002, read: read({ reader_login: "ada-new", reader_id: "901" }) });
    expect((await w.row("ada")).readers).toEqual([{ login: "ada-home", id: "902" }, { login: "ada-new", id: "901" }]);
    for (let i = 0; i < 6; i++) await w.look("ada", { read_at: 6_010 + i, read: read({ reader_login: `other-${i}`, reader_id: String(i) }) });
    expect((await w.row("ada")).readers).toHaveLength(5);
  });

  test("one conflict is one wake, though GitHub says unknown after every push to the base branch", async () => {
    const w = await world();
    await w.on("ada");
    const conflicts = () => w.row("ada").then((r: any) => r.shepherd_state);
    await w.look("ada", { read: read({ mergeable: false, mergeable_state: "dirty" }) });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
    expect(await conflicts()).toBe("conflicts");
    await w.look("ada", { read_at: 6_001, read: read({ mergeable: null, mergeable_state: "unknown" }) });
    expect(await conflicts()).toBe("conflicts");
    await w.look("ada", { read_at: 6_002, read: read({ mergeable: false, mergeable_state: "dirty" }) });
    expect((await w.row("ada")).shepherd_pending_reasons ?? []).toEqual([]);
    // A real answer ends it, and the next conflict is news again.
    await w.look("ada", { read_at: 6_003, read: read({ mergeable: true, mergeable_state: "clean" }) });
    expect(await conflicts()).not.toBe("conflicts");
    await w.look("ada", { read_at: 6_004, read: read({ mergeable: false, mergeable_state: "dirty" }) });
    expect((await w.row("ada")).shepherd_pending_reasons).toEqual(["conflict"]);
  });

  test("once the person cancelled the trigger, the next event takes the row and its card away", async () => {
    const w = await world();
    await w.on("ada");
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("watched_pull_requests").first()).shepherd_task_id, { status: "cancelled" }));
    // Two things at once: the first one ends it, the second finds nothing to do.
    const out = await w.look("ada", { notes: [note(2), note(3)] });
    expect(out.results[0].result).toBe("gone");
    expect(await w.rows()).toHaveLength(0);
    expect(await w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation).then((c: any) => c.pr_status ?? null))).toBeNull();
  });

  test("a bot's comment wakes only a shepherd that hears everything", async () => {
    const w = await world();
    await w.on("ada", { wakes: "everything" });
    await w.look("ada", { notes: [note(2, { author_login: "ci-bot[bot]", author_type: "Bot" })] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_last_wake_reason).toBe("bot_activity");
  });

  test("changes requested, a failed check and a conflict wake it as they do for a pull request the App serves", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", {
      read: read({ review_decision: "changes_requested", mergeable: false, mergeable_state: "dirty", checks: [{ name: "build", status: "completed", conclusion: "failure", updated_at: 3_000 }] }),
      notes: [note(5, { kind: "review", review_state: "changes_requested", body: "no" })],
    });
    const pending = (await w.row("ada")).shepherd_pending_reasons;
    expect(pending).toEqual(expect.arrayContaining(["changes_requested", "check_failed", "conflict"]));
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_last_wake_reason).toBe("conflict");
    expect(((await w.trigger("ada")).prompt as string)).toContain("build");
  });
});

describe("two machines, restarts and old looks", () => {
  test("two machines reporting the same comment wake the session once", async () => {
    const w = await world();
    await w.on("ada");
    const id = (await w.row("ada"))._id;
    const report = { id, read: read(), notes: [note(2)] };
    await w.looks("ada", [{ ...report, read_at: 6_000 }]);
    await w.looks("ada", [{ ...report, read_at: 6_001 }]);
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
    expect((await w.row("ada")).notes).toHaveLength(1);
    expect((await w.row("ada")).notes[0].listed_at).toBeDefined();
    // The second machine's look comes after the wake was delivered: it is still the same comment.
    await w.looks("ada", [{ ...report, read: read({ head_sha: "a-newer-commit" }), read_at: 6_002 }]);
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
    expect((await w.row("ada")).shepherd_pending_reasons ?? []).toEqual([]);
    // And the briefing that listed it does not list it again: a duplicate is not an edit.
    expect((await w.row("ada")).notes[0].listed_at).toBeDefined();
  });

  test("a shepherd that hears everything is not woken a second time by the same bot comment from a second machine", async () => {
    const w = await world();
    await w.on("ada", { wakes: "everything" });
    const id = (await w.row("ada"))._id;
    const report = { id, read: read(), notes: [note(2, { author_login: "ci-bot[bot]", author_type: "Bot" })] };
    await w.looks("ada", [{ ...report, read_at: 6_000 }]);
    await w.settle("ada");
    const woken = (await w.row("ada")).shepherd_noise_wakes?.length ?? 0;
    expect(woken).toBe(1);
    await w.looks("ada", [{ ...report, read: read({ head_sha: "a-newer-commit" }), read_at: 6_001 }]);
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_noise_wakes?.length ?? 0).toBe(woken);
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
  });

  test("a report sent twice, or again after the daemon restarts and reads everything once more, changes nothing", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1)] });
    await w.look("ada", { notes: [note(1), note(2)] });
    await w.settle("ada");
    const before = await w.row("ada");
    await w.look("ada", { notes: [note(1), note(2)] });
    await w.look("ada", { read_at: 6_500, notes: [note(2), note(1)] });
    await w.settle("ada");
    const after = await w.row("ada");
    expect(after.shepherd_wake_count).toBe(before.shepherd_wake_count);
    expect(after.seen).toEqual(before.seen);
    expect(after.shepherd_pending_reasons).toEqual(before.shepherd_pending_reasons);
    expect(after._creationTime).toBe(before._creationTime);
  });

  test("a look older than the newest one taken in changes nothing, even if it carries a comment the newer one did not", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { read_at: 9_000, read: read({ title: "Newer title" }) });
    const out = await w.look("ada", { read_at: 7_000, read: read({ title: "Older title" }), notes: [note(9)] });
    expect(out.results[0].result).toBe("stale");
    expect(await w.row("ada")).toMatchObject({ title: "Newer title", notes: [] });
  });

  test("two machines whose clocks are ten minutes apart are never compared: each says how long ago it looked", async () => {
    const w = await world();
    await w.on("ada");
    const id = (await w.row("ada"))._id;
    // The laptop's clock runs ten minutes ahead, the desktop's ten minutes behind. Neither sends a time, only "a moment ago".
    const ahead = await w.looks("ada", [{ id, read_ago_ms: 1_000, read: read({ title: "From the fast clock" }), notes: [] }], w.machine("ada", "laptop"));
    const behind = await w.looks("ada", [{ id, read_ago_ms: 500, read: read({ title: "From the slow clock" }), notes: [] }], w.machine("ada", "desktop"));
    expect(ahead.results[0].result).toBe("applied");
    expect(behind.results[0].result).toBe("applied");
    expect((await w.row("ada")).title).toBe("From the slow clock");
    // A machine behind that reports a problem is heard too, not dropped as an old look.
    const problem = await w.looks("ada", [{ id, read_ago_ms: 0, problem: "signed_out" }], w.machine("ada", "desktop"));
    expect(problem.results[0].result).toBe("applied");
  });

  test("how long ago a look was is clamped: none is from the future, and none older than a few minutes", async () => {
    const w = await world();
    await w.on("ada");
    const id = (await w.row("ada"))._id;
    const before = Date.now();
    await w.looks("ada", [{ id, read_ago_ms: -86_400_000, read: read({ title: "From the future" }), notes: [] }]);
    expect((await w.row("ada")).read_at).toBeLessThanOrEqual(Date.now());
    expect((await w.row("ada")).read_at).toBeGreaterThanOrEqual(before);
    // Saying it looked a year ago does not put it before the row's first look: it is taken for five minutes ago.
    const out = await w.looks("ada", [{ id, read_ago_ms: 365 * 86_400_000, read: read({ title: "Ancient" }), notes: [] }]);
    expect(out.results[0].result).toBe("stale");
    expect((await w.row("ada")).title).toBe("From the future");
  });

  test("a quiet look writes nothing, and rewrites only the time of the look once it is old", async () => {
    const w = await world();
    await w.on("ada");
    // The first look of a machine is written down (it may be the clean one that lifts another's problem); after it, a quiet one is not.
    expect((await w.look("ada")).results[0].result).toBe("applied");
    const first = await w.row("ada");
    const out = await w.look("ada");
    expect(out.results[0].result).toBe("unchanged");
    expect((await w.row("ada")).looked_at).toBe(first.looked_at);
    await w.t.run((ctx: any) => ctx.db.patch(first._id, { looked_at: Date.now() - 11 * 60_000, machines: [{ device_id: "", at: Date.now() - 11 * 60_000 }] }));
    expect((await w.look("ada", { read_at: 7_000 })).results[0].result).toBe("applied");
    expect(Date.now() - (await w.row("ada")).looked_at).toBeLessThan(5_000);
  });

  test("an edit of a comment already counted is news only to a shepherd that hears everything, and shows the comment again", async () => {
    const w = await world();
    await w.on("ada", { wakes: "everything", notes: [note(1)] });
    await w.look("ada", { notes: [note(1, { edited_at: 20_000, body: "changed my mind" })] });
    expect((await w.row("ada")).shepherd_pending_reasons).toEqual(["words_edited"]);
    expect((await w.row("ada")).notes).toHaveLength(1);
  });
});

describe("a message no machine took", () => {
  test("its comments are listed again in the message that replaces it, though the author has spoken since, and once one is taken they are not", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { notes: [note(2)] });
    await w.settle("ada");
    const first = await w.row("ada");
    expect(first.notes[0].listed_at).toBe(first.shepherd_last_wake_at);
    // The machine sleeps past the time a handover takes. The pull request's author speaks, and then someone new.
    const trigger = await w.trigger("ada");
    await w.t.run((ctx: any) => ctx.db.patch(trigger._id, { run_at: trigger.run_at - PICKUP_GRACE_MS - 1_000 }));
    const later = Date.now() + 1_000;
    await w.look("ada", { read_at: 6_001, notes: [note(2), note(3, { author_login: "carol", author_id: "300", created_at: later }), note(4, { created_at: later + 1 })] });
    await w.settle("ada");
    const rebuilt = (await w.trigger("ada")).prompt as string;
    expect(rebuilt).toContain("please look at 2");
    expect(rebuilt).toContain("please look at 4");
    const row = await w.row("ada");
    expect(row.shepherd_wake_count).toBe(1);
    expect(row.shepherd_unheard_at).toBeUndefined();
    expect(row.notes.find((n: any) => n.github_id === 2).listed_at).toBe(row.shepherd_last_wake_at);
    // This one is taken. The author's words after it answer what it listed.
    await w.t.run((ctx: any) => ctx.db.patch(trigger._id, { run_at: undefined, firing_claimed_at: Date.now(), last_run_at: Date.now() }));
    const after = Date.now() + 5_000;
    await w.look("ada", { read_at: 6_002, notes: [note(6, { author_login: "carol", author_id: "300", created_at: after }), note(7, { created_at: after + 1 })] });
    await w.settle("ada");
    const next = (await w.trigger("ada")).prompt as string;
    expect(next).toContain("please look at 7");
    expect(next).not.toContain("please look at 2");
  });
});

describe("where the line is for the first report", () => {
  test("a comment written after the machine read the pull request but before the first report is not lost", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1)], read_at: 5_000 });
    // The machine's next look finds a comment that was not in what it read when it turned the shepherd on.
    await w.look("ada", { notes: [note(1), note(2)] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
  });
});

describe("whose it is", () => {
  test("the same pull request watched by two people is two rows, and neither can read, report on or list the other's", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1)] });
    await w.on("bo");
    expect(await w.rows()).toHaveLength(2);
    const adaRow = await w.row("ada");
    const poll = await w.looks("bo", []);
    expect(poll.watch).toHaveLength(1);
    expect(poll.watch[0].id).not.toBe(adaRow._id);
    expect((await w.t.mutation(api.prShepherd.watch, { ...w.who("bo"), action: "status", repository: REPO, number: 7 } as any)).pull_request.session_short_id).toBe("jx7bo");
  });

  test("a report for someone else's row answers exactly as one for a row that does not exist", async () => {
    const w = await world();
    await w.on("ada");
    const adaRow = await w.row("ada");
    await w.on("bo");
    const gone = (await w.row("bo"))._id;
    await w.t.mutation(api.prShepherd.watch, { ...w.who("bo"), action: "off", repository: REPO, number: 7 } as any);
    const mine = await w.looks("bo", [{ id: adaRow._id, read_at: 9_000, read: read({ title: "hijacked" }), notes: [note(9)] }]);
    const missing = await w.looks("bo", [{ id: gone, read_at: 9_000, read: read({ title: "hijacked" }), notes: [note(9)] }]);
    expect(mine.results[0].result).toBe("gone");
    expect(missing.results[0].result).toBe("gone");
    expect(await w.row("ada")).toMatchObject({ title: "Fix the retry path", notes: [] });
  });

  test("a report never makes a row, and a row that is turned off takes no more reports", async () => {
    const w = await world();
    await w.on("ada");
    const id = (await w.row("ada"))._id;
    await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    expect(await w.rows()).toHaveLength(0);
    const out = await w.looks("ada", [{ id, read_at: 9_000, read: read(), notes: [note(9)] }]);
    expect(out.results[0].result).toBe("gone");
    expect(await w.rows()).toHaveLength(0);
  });

  test("a token that is not valid is refused", async () => {
    const w = await world();
    await expect(w.t.mutation(api.prShepherd.watchLooks, { api_token: "nope", reports: [] } as any)).rejects.toThrow(/Unauthorized/);
  });
});

describe("limits on what a machine sends", () => {
  test("every text is cut, and the notes a row keeps and the things it remembers are capped", async () => {
    const w = await world();
    await w.on("ada");
    const many = Array.from({ length: LIMITS.notesPerReport + 20 }, (_, i) => note(100 + i, { body: "x".repeat(LIMITS.body + 500), author_login: "d".repeat(500), author_association: "NONE" }));
    await w.look("ada", { read: read({ title: "t".repeat(2_000), head_ref: "r".repeat(2_000), checks: Array.from({ length: 80 }, (_, i) => ({ name: `c${i}`, status: "completed", conclusion: "success", updated_at: 1 })) }), notes: many });
    const row = await w.row("ada");
    expect(row.title.length).toBe(LIMITS.text);
    expect(row.head_ref.length).toBe(LIMITS.text);
    expect(row.checks).toHaveLength(LIMITS.checks);
    expect(row.notes).toHaveLength(LIMITS.notesKept);
    expect(row.notes[0].body.length).toBe(LIMITS.body);
    expect(row.notes[0].author_login.length).toBe(LIMITS.short);
    expect(row.seen.length).toBeLessThanOrEqual(LIMITS.seen);
  });

  test("a call carries at most a set number of reports, and the rest are not read", async () => {
    const w = await world();
    await w.on("ada");
    const id = (await w.row("ada"))._id;
    const out = await w.looks("ada", Array.from({ length: LIMITS.reports + 5 }, (_, i) => ({ id, read_at: 6_000 + i, read: read(), notes: [] })));
    expect(out.results).toHaveLength(LIMITS.reports);
  });

  test("at most a set number of pull requests can be watched from one account", async () => {
    const w = await world();
    for (let n = 1; n <= LIMITS.perUser; n++) await w.on("ada", { number: n });
    await expect(w.on("ada", { number: 99 })).rejects.toThrow(/At most/);
  });
});

describe("when it ends", () => {
  test("a merge takes the row away and stands the shepherd down, as for a pull request the App serves", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { read: read({ state: "merged" }) });
    expect(await w.rows()).toHaveLength(0);
    expect((await w.trigger("ada")).status).toBe("completed");
  });

  test("turning it off retires the trigger and clears the card", async () => {
    const w = await world();
    await w.on("ada");
    const card = () => w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation).then((c: any) => c.pr_status));
    expect(await card()).toMatchObject({ repository: REPO, number: 7, watch: { looked_at: expect.any(Number) } });
    await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    expect(await card()).toBeFalsy();
    expect((await w.trigger("ada")).status).toBe("completed");
  });

  test("deleting the session, or a temporary one, takes its watched pull requests with it", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("bo");
    await w.t.mutation(internal.sessionDelete.purgeConversationRows, { conversation_id: String(w.ids.ada.conversation) });
    expect((await w.rows()).map((r) => String(r.user_id))).toEqual([String(w.ids.bo.user_id)]);
  });

  test("deleting the account deletes its watched pull requests", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("bo");
    await w.t.run(async (ctx: any) => {
      const { purgeAccountPass } = await import("./accountDelete");
      while (await purgeAccountPass(ctx, w.ids.ada.user_id)) { /* passes */ }
    });
    expect((await w.rows()).map((r) => String(r.user_id))).toEqual([String(w.ids.bo.user_id)]);
  });
});

describe("the card", () => {
  test("says when the machine last looked, and why it cannot", async () => {
    const w = await world();
    await w.on("ada");
    const card = () => w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation).then((c: any) => c.pr_status));
    await w.look("ada", { read: undefined, problem: "signed_out" });
    expect((await card()).watch.problem).toBe("signed_out");
    await w.look("ada", { read_at: 7_000, read: read({ title: "A new title" }) });
    expect((await card()).watch.problem).toBeUndefined();
    expect((await card()).title).toBe("A new title");
  });
});

describe("the App takes over", () => {
  test("the shepherd moves to the row with what was seen, the choice, the trigger and what waits, and the watched row goes in the same step", async () => {
    const w = await world();
    await w.on("ada", { wakes: "everything", notes: [note(1)] });
    await w.look("ada", { notes: [note(1), note(2)] });
    const watched = await w.row("ada");
    expect(watched.shepherd_pending_reasons).toEqual(["issue_comment_created"]);
    const { pr } = await appServes(w);
    expect(await w.rows()).toHaveLength(1);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect(await w.rows()).toHaveLength(0);
    const row = await w.t.run((ctx: any) => ctx.db.get(pr));
    expect(row).toMatchObject({
      shepherd_enabled: true, shepherd_conversation_id: w.ids.ada.conversation, shepherd_wakes: "everything",
      shepherd_task_id: watched.shepherd_task_id, shepherd_pending_reasons: ["issue_comment_created"],
    });
    expect(row.shepherd_wake_chain_until).toBeGreaterThan(Date.now());
    const comments = await w.t.run((ctx: any) => ctx.db.query("review_comments").collect());
    expect(comments.map((c: any) => c.github_comment_id).sort()).toEqual([1, 2]);
    // A page comment is stored as its webhook stores it: not among the session's own comments, and open to an edit.
    for (const c of comments) { expect(c.conversation_id).toBeUndefined(); expect(c.author_kind).toBeUndefined(); }
    const card = await w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation).then((c: any) => c.pr_status));
    expect(card.pr_id).toBe(pr);
    expect(card.watch).toBeUndefined();
    // The reason that waited still goes out, from the new row.
    await w.t.mutation(internal.prShepherd.wake, { pr_id: pr, reason: "issue_comment_created", attempt: 1, chain: row.shepherd_wake_chain_until });
    expect((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_wake_count).toBe(1);
  });

  test("a comment that only an unread message listed is still listed again from the new row", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { notes: [note(2)] });
    await w.settle("ada");
    const watched = await w.row("ada");
    // That message was given back before any machine took it (lib/prWakeUnread), and the author has spoken since.
    await w.t.run((ctx: any) => ctx.db.patch(watched._id, { ...unheardWake(watched), shepherd_pending_reasons: ["issue_comment_created"], notes: [...watched.notes, { ...watched.notes[0], github_id: 3, body: "on it", author_login: "carol", author_id: "300", created_at: Date.now() + 1_000, listed_at: undefined }] }));
    await w.t.run((ctx: any) => ctx.db.patch(watched.shepherd_task_id, { run_at: undefined }));
    const { pr } = await appServes(w);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    const row = await w.t.run((ctx: any) => ctx.db.get(pr));
    expect(row.shepherd_unheard_at).toBe(watched.shepherd_last_wake_at);
    await w.t.mutation(internal.prShepherd.wake, { pr_id: pr, reason: "issue_comment_created", attempt: 1, chain: row.shepherd_wake_chain_until });
    expect((await w.trigger("ada")).prompt).toContain("please look at 2");
    expect((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_unheard_at).toBeUndefined();
  });

  test("a comment the machine already reported, then the webhook for the same comment: the session hears it once", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { notes: [note(2)] });
    await w.settle("ada");
    expect((await w.row("ada")).shepherd_wake_count).toBe(1);
    const { pr } = await appServes(w);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    await pageCommentWebhook(w, 2);
    const row = await w.t.run((ctx: any) => ctx.db.get(pr));
    expect(row.shepherd_wake_count).toBe(1);
    expect(row.shepherd_pending_reasons ?? []).toEqual([]);
    expect(await w.t.run((ctx: any) => ctx.db.query("review_comments").collect())).toHaveLength(1);
    // A different comment is news.
    await pageCommentWebhook(w, 3);
    expect((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_pending_reasons).toEqual(["issue_comment_created"]);
  });

  test("a pull request row being made schedules the move, and only when someone watched it", async () => {
    const w = await world();
    const scheduled = () => w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect().then((all: any[]) => all.filter((f) => /takeOverWatchedRows/.test(f.name))));
    await appServes(w, { number: 8 });
    expect(await scheduled()).toHaveLength(0);
    await w.on("ada");
    await appServes(w, { number: 7, github_pr_id: 701 });
    expect(await scheduled()).toHaveLength(1);
  });

  test("a person who cannot open the pull request, or a row someone else already shepherds, keeps their own row and their polling", async () => {
    const w = await world();
    await w.on("bo");
    const { pr } = await appServes(w);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect(await w.rows()).toHaveLength(1);
    expect((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_enabled ?? false).toBe(false);
    const poll = await w.looks("bo", []);
    expect(poll.watch).toHaveLength(1);
  });

  test("a pull request the App already has a shepherd on is not taken from it", async () => {
    const w = await world();
    await w.on("ada");
    const { pr } = await appServes(w);
    await w.t.run((ctx: any) => ctx.db.patch(pr, { shepherd_enabled: true, shepherd_conversation_id: w.ids.bo.conversation }));
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect(await w.rows()).toHaveLength(1);
    expect(String((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_conversation_id)).toBe(String(w.ids.bo.conversation));
  });

  test("while the App serves it, nothing of that person's is asked for", async () => {
    const w = await world();
    await w.on("ada");
    const { pr } = await appServes(w);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect((await w.looks("ada", [])).watch).toEqual([]);
  });
});
