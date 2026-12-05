import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildFixture } from "./messages/fixture";
import { localBackend } from "./messages";
import { resolveChat, resolveTarget } from "./resolve";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "imsg-resolve-"));
process.env.IMSG_MESSAGES_DIR = dir;
process.env.IMSG_ADDRESSBOOK_DIR = path.join(dir, "no-contacts");

beforeAll(() => buildFixture(dir));

describe("resolveTarget", () => {
  const b = localBackend();

  test("a chat id", async () => {
    expect((await resolveTarget(b, "11")).chat?.name).toBe("Weekend plans");
  });

  test("an address finds its direct chat, never the group it is also in", async () => {
    const r = await resolveTarget(b, "+1 (555) 123-0001");
    expect(r.chat?.id).toBe(10);
  });

  test("an address with no chat yet is the address a first message opens", async () => {
    const r = await resolveTarget(b, "new@example.com");
    expect(r.chat).toBeNull();
    expect(r.address).toBe("new@example.com");
  });

  test("a group by name", async () => {
    expect((await resolveTarget(b, "weekend")).chat?.id).toBe(11);
  });

  test("errors name the command the person types", async () => {
    await expect(resolveTarget(b, "999", "cast imsg")).rejects.toThrow('Run "cast imsg ls"');
    await expect(resolveChat(b, "new@example.com", "cast imsg")).rejects.toThrow('"cast imsg send" starts one');
  });
});
