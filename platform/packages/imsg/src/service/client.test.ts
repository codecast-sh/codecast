import { expect, test } from "bun:test";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { connectMessages } from "./client";

// A far end that writes a line that is not JSON must not throw inside the
// client's data handler (the daemon runs this client): the bad line is
// skipped and the real reply still lands.
test("a line that is not a reply is skipped", async () => {
  const socketPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "imsg-client-")), "s.sock");
  const server = net.createServer((sock) => {
    sock.on("data", (chunk) => {
      const req = JSON.parse(String(chunk).trim());
      sock.write("this is not json\n");
      sock.write(JSON.stringify({ id: req.id, result: 42 }) + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(socketPath, r));
  const client = await connectMessages(socketPath);
  try {
    expect(await client.lastMessageId()).toBe(42);
  } finally {
    client.close();
    server.close();
  }
});
