// Run: node --test packages/electron/liveCallFile.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLiveCallFile, liveCallFilePath } = require("./liveCallFile");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "live-call-"));
}

test("writes the live state with this pid, and rewrites only on a change", () => {
  const dir = tmpDir();
  let t = 1000;
  const write = createLiveCallFile({ dir, pid: 4242, now: () => t });
  write(true);
  assert.deepEqual(JSON.parse(fs.readFileSync(liveCallFilePath(dir), "utf8")), { live: true, pid: 4242, at: 1000 });
  t = 2000;
  write(true);
  assert.equal(JSON.parse(fs.readFileSync(liveCallFilePath(dir), "utf8")).at, 1000);
  write(false);
  assert.deepEqual(JSON.parse(fs.readFileSync(liveCallFilePath(dir), "utf8")), { live: false, pid: 4242, at: 2000 });
  assert.deepEqual(fs.readdirSync(dir), ["desktop-live-call.json"]);
});

test("a failed write never throws and is retried on the next report", () => {
  let fail = true;
  let writes = 0;
  const fsImpl = {
    mkdirSync() {},
    writeFileSync() { if (fail) throw new Error("EACCES"); writes++; },
    renameSync() {},
  };
  const write = createLiveCallFile({ dir: "/nowhere", fsImpl });
  write(true);
  fail = false;
  write(true);
  assert.equal(writes, 1);
});
