import { expect, test, spyOn } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, world } from "./workQueue.testkit";

for (const via of ["web", "cli"] as const) {
  test(`${via} Codex restart imports history using current permission settings`, async () => {
    const w = await world({ machines: [{ id: "mac", reserved: "Personal work" }] });
    const id = await w.conv(`permissions-${via}`, { agent_type: "codex", owner_device_id: "mac", message_count: 2 });
    if (via === "web") await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
    else await w.t.mutation(api.conversations.cliRestartSession, { session: String(id), api_token: TOKEN });
    const commands = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
    const resume = commands.find(c => c.command === "resume_session");
    expect(resume).toBeDefined();
    expect(resume!.target_device_id).toBe("mac");
    const visible = await w.t.query(api.users.getMyPendingCommands, { api_token: TOKEN, device_id: "mac" });
    expect(visible.some(c => c.command === "resume_session")).toBe(true);
    expect(JSON.parse(resume!.args)).toMatchObject({ conversation_id: id, agent_type: "codex", force_reconstitute: true });
    expect((await w.row(id)).session_id).toBe(`s-permissions-${via}`);
  }, 60_000);
}

test("Codex restart replaces a plain queued resume with an ordered kill and rebuild", async () => {
  const w = await world();
  const id = await w.conv("plain-resume", { agent_type: "codex", owner_device_id: "mac", message_count: 2 });
  await w.asUser.mutation(api.users.resumeSession, { conversation_id: id });
  await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
  const commands = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
  const resumes = commands.filter(c => c.command === "resume_session" && !c.executed_at);
  const kill = commands.find(c => c.command === "kill_session");
  expect(resumes).toHaveLength(1);
  expect(kill).toBeDefined();
  expect(kill!.created_at).toBeLessThan(resumes[0].created_at);
  expect(JSON.parse(resumes[0].args).force_reconstitute).toBe(true);
});

test("rebuilding preserves queued move instructions and settles its request", async () => {
  const w = await world();
  const id = await w.conv("move", { agent_type: "codex", owner_device_id: "mac2", message_count: 2 });
  const moveArgs = { conversation_id: id, reparented: true, git_remote_url: "git@example.com:repo", device_changed: true, from_device: "mac", codex_profile: "work" };
  const old = await w.t.run(ctx => ctx.db.insert("daemon_commands", { user_id: w.user, command: "resume_session", target_device_id: "mac2", request_id: "move-1", args: JSON.stringify(moveArgs), created_at: Date.now() }));
  await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
  const commands = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
  const resume = commands.find(c => c.command === "resume_session" && !c.executed_at)!;
  expect(JSON.parse(resume.args)).toMatchObject(moveArgs);
  expect(resume.target_device_id).toBe("mac2");
  expect(commands.find(c => c._id === old)?.executed_at).toBeDefined();
  expect(commands.find(c => c._id === old)?.error).toContain("did not execute");
  expect(commands.find(c => c._id === old)?.request_id).toBe("move-1");
});

test("restart ignores a queued resume for the previous owner", async () => {
  const w = await world();
  const id = await w.conv("owner-changed", { agent_type: "codex", owner_device_id: "linux", message_count: 2 });
  await w.t.run(ctx => ctx.db.insert("daemon_commands", { user_id: w.user, command: "resume_session", target_device_id: "mac", args: JSON.stringify({ conversation_id: id, reparented: true, from_device: "old" }), created_at: Date.now() }));
  await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
  const rows = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
  const resume = rows.find(c => c.command === "resume_session" && !c.executed_at)!;
  expect(resume.target_device_id).toBe("linux");
  expect(JSON.parse(resume.args).reparented).toBeUndefined();
  expect(JSON.parse(resume.args).from_device).toBeUndefined();
});

test("repair carries an older move into a queued restart pair", async () => {
  const w = await world();
  const id = await w.conv("join-move", { owner_device_id: "mac2", message_count: 2 });
  const move = { conversation_id: id, reparented: true, git_remote_url: "git@example.com:repo", device_changed: true, from_device: "mac" };
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    await w.t.run(ctx => ctx.db.insert("daemon_commands", { user_id: w.user, command: "resume_session", target_device_id: "mac2", request_id: "move-old", args: JSON.stringify(move), created_at: Date.now() }));
  clock.mockReturnValue(start + 40_000);
  await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
  const before = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
  expect(before.filter(c => c.command === "kill_session" && !c.executed_at)).toHaveLength(1);
  expect(before.filter(c => c.command === "resume_session" && !c.executed_at)).toHaveLength(2);
  clock.mockReturnValue(start + 45_000);
  await w.t.mutation(api.conversations.cliRestartSession, { session: String(id), api_token: TOKEN, repair: true });
  const rows = await w.t.run(ctx => ctx.db.query("daemon_commands").collect());
  const resumes = rows.filter(c => c.command === "resume_session" && !c.executed_at);
  expect(resumes).toHaveLength(1);
  expect(JSON.parse(resumes[0].args)).toMatchObject({ ...move, force_reconstitute: true });
  } finally { clock.mockRestore(); }
});

for (const elapsed of [4 * 60_000, 10 * 60_000]) {
  test(`a restart after ${elapsed}ms gives each rebuild its own live stop`, async () => {
    const w = await world();
    const id = await w.conv("stop-pair", { agent_type: "codex", owner_device_id: "mac", message_count: 2 });
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
      clock.mockReturnValue(start + elapsed);
      await w.asUser.mutation(api.users.resumeSession, { conversation_id: id });
      clock.mockReturnValue(start + elapsed + 1000);
      await w.asUser.mutation(api.conversations.restartSession, { conversation_id: id });
      const visible = await w.t.query(api.users.getMyPendingCommands, { api_token: TOKEN, device_id: "mac" });
      const sequence = visible.filter(c => JSON.parse(c.args).conversation_id === id).map(c => c.command);
      expect(sequence).toEqual(elapsed < 300_000
        ? ["kill_session", "resume_session", "kill_session", "resume_session"]
        : ["kill_session", "resume_session"]);
    } finally { clock.mockRestore(); }
  });
}
