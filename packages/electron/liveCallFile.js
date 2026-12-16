// Tells the CLI daemon on this machine whether the app holds a live call.
//
// The daemon updates the desktop app out of band, and when the app is below
// the server's version floor it quits and relaunches it even while it runs
// (cli desktopUpdate.ts). On 2026-10-05 that cut three people out of a huddle
// (cl-137, ct-111015). The daemon cannot see inside the app, so the app writes
// this file whenever "some window holds a live call or recording" changes, and
// the daemon leaves a running app alone while it says live.
//
// The file carries this process's pid: a file left by an app that crashed says
// nothing once that pid is gone, so the daemon never waits on a dead call.

const fs = require("fs");
const path = require("path");

const LIVE_CALL_FILE = "desktop-live-call.json";

function liveCallFilePath(dir) {
  return path.join(dir, LIVE_CALL_FILE);
}

// Returns write(live): writes only on a change, never throws.
function createLiveCallFile({ dir, pid = process.pid, now = Date.now, fsImpl = fs }) {
  let last = null;
  return function write(live) {
    const value = live === true;
    if (value === last) return;
    last = value;
    try {
      fsImpl.mkdirSync(dir, { recursive: true });
      const file = liveCallFilePath(dir);
      const tmp = `${file}.${pid}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ live: value, pid, at: now() }));
      fsImpl.renameSync(tmp, file);
    } catch {
      // Best effort: without the file the daemon behaves as it always did.
      last = null;
    }
  };
}

module.exports = { LIVE_CALL_FILE, liveCallFilePath, createLiveCallFile };
