// Is the voice window's page alive?
//
// Every Start and Join on the desktop is a command to the page in the voice
// window, which is hidden most of its life. That page also reloads itself for
// each web deploy. When such a reload fails (the network, an error answer from
// the server, a script that never arrives) nobody sees it, and a shell that
// goes on calling the window a host sends every press into an empty page until
// the app restarts (ct-118197).
//
// So the page has to say it is up again after EVERY load. One that does not
// within BOOT_MS, or whose load or renderer fails outright, stops being the
// host at once, and is loaded again on a doubling wait until it answers. A page
// that is only slow gets as long again before the reload, which would cut short
// a load about to finish, and declaring itself in that time calls it off. The
// wait has a cap and no end: a page that is only signed out also says nothing,
// and one quiet reload every few minutes costs it nothing.
//
// Policy and timers only, so it is tested without an Electron app.

const BOOT_MS = 20_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;

function createVoiceHostWatch({ onLost, reload, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let failures = 0;
  let booting = false;

  function after(ms, fn) {
    clearTimer(timer);
    timer = setTimer(fn, ms);
  }

  function lost(reason, firstWait = RETRY_MIN_MS) {
    booting = false;
    const wait = Math.min(RETRY_MAX_MS, firstWait * 2 ** failures);
    failures += 1;
    // Told once per incident: the retries of one dead page are not news.
    onLost(reason, failures === 1);
    after(wait, reload);
  }

  return {
    /** A new document is loading: the page has BOOT_MS to declare itself. */
    loading() {
      // A page that loads itself over and over never came up: the first
      // load's deadline stands.
      if (booting) return;
      booting = true;
      after(BOOT_MS, () => lost("no-answer", BOOT_MS));
    },
    /** The page is up and listening. */
    ready() {
      booting = false;
      clearTimer(timer);
      timer = null;
      failures = 0;
    },
    lost: (reason) => lost(reason),
    /** A window heard nothing back. A page still loading keeps its BOOT_MS:
     *  loading it again would only start it over. */
    silent() {
      if (booting) return false;
      lost("silent");
      return true;
    },
    stop() {
      booting = false;
      clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { createVoiceHostWatch, BOOT_MS, RETRY_MIN_MS, RETRY_MAX_MS };
