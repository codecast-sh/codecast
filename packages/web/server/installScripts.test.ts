import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { CLOSED_PICTURE_PAGE } from "@codecast/shared/contracts/closedPictures";
import { registerInstallScripts } from "./installScripts";

const dist = mkdtempSync(join(tmpdir(), "install-scripts-"));
writeFileSync(join(dist, "install.sh"), "#!/bin/sh\n");
afterAll(() => rmSync(dist, { recursive: true, force: true }));

const captured: Record<string, unknown>[] = [];
const app = new Hono();
registerInstallScripts(app, dist, (_event, properties) => captured.push(properties));
app.get("*", (c) => c.html("the app"));

const read = async (path: string) => {
  const response = await app.request(path);
  return { status: response.status, body: await response.text() };
};

test("a closed picture's address opens the app and counts as no install", async () => {
  for (const token of ["0123456789abcdef".repeat(2), "0123456789ABCDEF".repeat(2)]) {
    expect(await read(CLOSED_PICTURE_PAGE + token)).toEqual({ status: 200, body: "the app" });
  }
  expect(captured).toEqual([]);
});

test("a channel's install link still serves the script and names its channel", async () => {
  expect(await read("/i/scorecard")).toEqual({ status: 200, body: "#!/bin/sh\n" });
  expect(captured).toEqual([{ script: "sh", source: "scorecard" }]);
  expect((await read("/i/not_a_channel")).status).toBe(404);
  expect((await read("/install")).body).toBe("#!/bin/sh\n");
});
