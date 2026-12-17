import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// The shared MCP gestures are store actions: the rows move in the same tick, and the
// dispatch side effect (convex/dispatch.ts) carries the write and throws on a refusal,
// which is what puts the paint back.
const server = (id: string) => ({ _id: id, name: `srv-${id}`, host: "mcp.example.com", has_key: true, can_manage: true });
const tool = (id: string, serverId: string, enabled = false) => ({ _id: id, server_id: serverId, name: `t-${id}`, enabled });

describe("shared MCP gestures", () => {
  const owner = {};
  const sent: Array<[string, unknown[]]> = [];
  beforeEach(() => {
    sent.length = 0;
    useInboxStore.setState({
      mcpServers: { s1: server("s1"), s2: server("s2") },
      mcpServerTools: { t1: tool("t1", "s1"), t2: tool("t2", "s1", true), t3: tool("t3", "s2") },
      pending: {},
    } as any);
    useInboxStore.getState()._setDispatch(async (name: string, args: unknown[]) => { sent.push([name, args]); return null; }, { owner });
  });
  afterEach(() => useInboxStore.getState()._clearDispatch(owner));

  it("a tool's switch flips only enabled and sends the hash the review showed", () => {
    useInboxStore.getState().setMcpTool("t1", true, "hash-1");
    const s = useInboxStore.getState() as any;
    expect(s.mcpServerTools.t1.enabled).toBe(true);
    expect(s.mcpServerTools.t1.enabled_by_name).toBeUndefined();
    expect(sent).toEqual([["setMcpTool", ["t1", true, "hash-1"]]]);
  });

  it("removing a server takes it out at once, and leaves another server's", () => {
    useInboxStore.getState().removeMcpServer("s1");
    const s = useInboxStore.getState() as any;
    expect(Object.keys(s.mcpServers)).toEqual(["s2"]);
    expect(s.mcpServerTools.t3).toBeDefined();
    expect(sent).toEqual([["removeMcpServer", ["s1"]]]);
  });
});
