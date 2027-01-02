import { describe, expect, test } from "bun:test";
import { dispatch } from "./dispatch";
import { createSessionFromCli } from "./spawn";
import { makeFakeDb } from "./testDb";

// A session launched from the device dropdown onto a cloud host: parked for
// the laptop to place it, or started natively where the host already holds
// the folder (ct-49427).
describe("createSession — dropdown-targeted cloud host launches (ct-49427)", () => {
  const ME = "users_me";
  const BOT = "users_bot";
  const TEAM = "teams_ours";
  const HOST = "cloud-host";
  const ctx = (db: any) => ({ auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) }, db });
  function cloudDb(opts: { laptopOnline?: boolean } = {}) {
    return makeFakeDb({
      rate_limits: [], directory_team_mappings: [], conversations: [], daemon_commands: [], change_log: [], local_view_heads: [],
      docs: [], plans: [], tasks: [], session_owners: [], pending_messages: [],
      users: [{ _id: ME }, { _id: BOT, is_bot: true, name: "Mr Bot", team_id: TEAM }],
      team_memberships: [{ _id: "member", user_id: ME, team_id: TEAM, role: "member" }],
      devices: [
        { _id: "dev_host", user_id: ME, device_id: HOST, label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true, last_seen: 0, local_project_roots: ["/home/ubuntu/work/app"], cloud_host: { managed_by: "laptop", state: "stopped", at: 0 } },
        { _id: "dev_laptop", user_id: ME, device_id: "laptop", label: "macOS - MacBook", platform: "darwin", is_remote: false, last_seen: opts.laptopOnline === false ? 0 : Date.now(), local_project_roots: ["/Users/me/src/app"] },
        { _id: "dev_box", user_id: BOT, device_id: "bot-box", label: "Linux - ip-10-0-0-1", platform: "linux", is_remote: true, last_seen: Date.now(), local_project_roots: ["/home/bot/work/app"] },
      ],
    });
  }
  const create = (db: any, args: Record<string, unknown>) => (dispatch as any)._handler(ctx(db), {
    action: "createSession", args: [{ session_id: "client-session", agent_type: "claude_code", project_path: "/Users/me/src/app", git_root: "/Users/me/src/app", ...args }],
  });
  const commands = (db: any) => db._tables.daemon_commands.map((c: any) => c.command);

  test("a pool pick parks on a member and limits the preparer to that team's pool", async () => {
    const { placementTarget } = await import("./cloud");
    const db = cloudDb();
    const pool = { team: TEAM, name: "Workers" };
    await db.insert("directory_team_mappings", { user_id: ME, path_prefix: "/Users/me/src/app", team_id: TEAM, auto_share: true });
    await db.patch("dev_host", { routing_pool: pool });
    for (const [device_id, team] of [["peer", TEAM], ["outside", "other"]]) {
      await db.insert("devices", { device_id, user_id: ME, is_remote: true, platform: "linux", routing_pool: { ...pool, team } });
    }
    const args = { target_device_id: HOST, cloud_device_id: HOST, target_picked: true };
    await expect(create(db, { ...args, target_pool: { ...pool, name: "Old" } })).rejects.toThrow("Pool membership changed");
    const id = await create(db, { ...args, target_pool: pool });
    const target = await (placementTarget as any)._handler(ctx(db), { conversation_id: id });
    expect(target).toMatchObject({ machine_default: true, pool_picked: true });
    expect((await db.get(id)).cloud_machine_default).toBe("pool");
    expect(target.eligible_hosts.sort()).toEqual([HOST, "peer"]);
    expect(commands(db)).toEqual(["cloud_spawn"]);
  });

  test("a second clone takes the pool of its repository's team, and stays private to its owner", async () => {
    const db = cloudDb();
    const pool = { team: TEAM, name: "Workers" };
    await db.patch("dev_host", { routing_pool: pool });
    await db.insert("directory_team_mappings", { user_id: ME, path_prefix: "/Users/me/src/app", team_id: TEAM, auto_share: true, repository: "acme/app" });
    const clone = { project_path: "/Users/me/src/app-2", git_root: "/Users/me/src/app-2" };
    const args = { ...clone, target_device_id: HOST, cloud_device_id: HOST, target_picked: true, target_pool: pool };
    await expect(create(db, args)).rejects.toThrow("Choose a pool");
    await db.insert("conversations", { user_id: ME, ...clone, git_remote_url: "git@github.com:acme/app.git", started_at: 1, updated_at: 1 });
    const row = await db.get(await create(db, args));
    expect(row).toMatchObject({ team_id: TEAM, is_private: true, owner_device_id: HOST });
    expect(row.auto_shared).toBeFalsy();
  });

  test("the mobile shape (target_device_id = own host, no cloud_device_id, a /Users path) parks; isolated is dropped", async () => {
    const db = cloudDb();
    const id = await create(db, { target_device_id: HOST, isolated: true });
    const row = await db.get(id);
    expect(row).toMatchObject({ owner_device_id: HOST, cloud_placement: "pending" });
    expect(typeof row.cloud_placement_token).toBe("string");
    expect(commands(db)).toEqual(["cloud_spawn"]);
    expect(JSON.parse(db._tables.daemon_commands[0].args)).toMatchObject({ conversation_id: id, cloud_device_id: HOST, placement_token: row.cloud_placement_token });
    expect(db._tables.daemon_commands[0].target_device_id).toBe("laptop");
  });

  test("a team agent box target keeps a plain start_session (never parked)", async () => {
    const db = cloudDb();
    const id = await create(db, { target_device_id: "bot-box", project_path: "/home/bot/work/app", git_root: "/home/bot/work/app" });
    expect(await db.get(id)).toMatchObject({ user_id: BOT, owner_device_id: "bot-box" });
    expect((await db.get(id)).cloud_placement).toBeUndefined();
    expect(commands(db)).toEqual(["start_session"]);
  });

  test("a host is only the default when the client says nobody picked it; a client that says nothing named it", async () => {
    for (const [extra, isDefault] of [[{ target_picked: false }, true], [{ target_picked: true }, undefined], [{}, undefined]] as const) {
      for (const cloud of [{}, { cloud_device_id: HOST }]) {
        const db = cloudDb();
        const row = await db.get(await create(db, { target_device_id: HOST, ...cloud, ...extra }));
        expect(row).toMatchObject({ owner_device_id: HOST, cloud_placement: "pending" });
        expect(row.cloud_machine_default).toBe(isDefault);
      }
    }
  });

  test("cloud_device_id naming an agent box is refused before any row exists", async () => {
    const db = cloudDb();
    await expect(create(db, { target_device_id: "bot-box", cloud_device_id: "bot-box" })).rejects.toThrow("Not a cloud host you own");
    expect(db._tables.conversations).toEqual([]);
  });

  test("a folder the host already holds starts natively there", async () => {
    const db = cloudDb();
    const wt = "/home/ubuntu/work/app/.codecast/worktrees/x";
    const id = await create(db, { target_device_id: HOST, project_path: wt, git_root: wt });
    expect((await db.get(id)).cloud_placement).toBeUndefined();
    expect(commands(db)).toEqual(["start_session"]);
    expect(db._tables.daemon_commands[0].target_device_id).toBe(HOST);
  });

  test("cloud_device_id with no online laptop parks, targets the most-recent laptop, and says it is waiting", async () => {
    const db = cloudDb({ laptopOnline: false });
    const id = await create(db, { target_device_id: HOST, cloud_device_id: HOST });
    const row = await db.get(id);
    expect(row).toMatchObject({ owner_device_id: HOST, cloud_placement: "pending" });
    expect(row.session_error).toContain("Waiting for MacBook to come online");
    expect(commands(db)).toEqual(["cloud_spawn"]);
    expect(db._tables.daemon_commands[0].target_device_id).toBe("laptop");
  });

  test("cast spawn: --device is binding, a machine the CLI filled in or the saved default is not, and the answer names the machine", async () => {
    const spawn = async (args: Record<string, unknown>, saved?: string, folder = "/Users/me/src/app") => {
      const db = cloudDb();
      if (saved) await db.insert("client_state", { user_id: ME, ui: { default_device: saved } });
      await db.patch("dev_laptop", { local_project_roots: [folder], platform: folder.startsWith("/home/") ? "linux" : "darwin" });
      await db.patch("dev_host", { last_seen: Date.now() });
      const r = await (createSessionFromCli as any)._handler({ ...ctx(db), scheduler: { runAfter: async () => {} } }, { agent_type: "claude_code", prompt: "do it", project_path: folder, git_root: folder, ...args });
      return { r, row: await db.get(r.conversation_id) };
    };
    const named = await spawn({ device: HOST });
    expect(named.row).toMatchObject({ owner_device_id: HOST, cloud_placement: "pending" });
    expect(named.row.cloud_machine_default).toBeUndefined();
    expect(named.r.machine).toEqual({ name: "Cloud Linux", device_id: HOST, preparing: true });
    expect((await spawn({ device: HOST, device_default: true })).row.cloud_machine_default).toBe(true);
    const saved = await spawn({}, HOST, "/home/me/src/app");
    expect(saved.row).toMatchObject({ owner_device_id: HOST, cloud_placement: "pending", cloud_machine_default: true });
  });
});
