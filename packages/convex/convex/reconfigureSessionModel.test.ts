import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { reconfigureSession } from "./conversations";
import { findModelOption } from "@codecast/shared/contracts";

const ME = "users_me";
const context = (db: ReturnType<typeof makeFakeDb>) => ({ db, auth: { getUserIdentity: async () => ({ subject: `${ME}|session` }) } });

function blankAntigravity() {
  return makeFakeDb({
    users: [{ _id: ME }],
    devices: [{ _id: "device_own", user_id: ME, device_id: "laptop", label: "Laptop", platform: "darwin", last_seen: Date.now(), local_project_roots: ["/Users/me/src/app"] }],
    conversations: [{
      _id: "conv_1", user_id: ME, agent_type: "antigravity", session_id: "sess-1", message_count: 0, status: "active",
      project_path: "/Users/me/src/app", git_root: "/Users/me/src/app", owner_device_id: "laptop",
    }],
    daemon_commands: [],
    pending_messages: [],
  });
}

// ct-103108: the Antigravity picker lists the device's reported model inventory,
// which findModelOption accepts; reconfigureSession must accept the same ids.
describe("reconfigureSession accepts every model the picker offers (ct-103108)", () => {
  test("a blank Antigravity session takes claude-opus-5-5, a model findModelOption accepts", async () => {
    expect(findModelOption("antigravity", "claude-opus-5-5")).toBeDefined();
    const db = blankAntigravity();
    await (reconfigureSession as any)._handler(context(db), { conversation_id: "conv_1", model: "claude-opus-5-5" });
    const row = await db.get("conv_1");
    expect(row.model).toBe("claude-opus-5-5");
  });
});
