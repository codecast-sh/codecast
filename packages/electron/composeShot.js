// A session from a screenshot: frame a region of the screen, then the compose
// popup opens with it attached (the screenshotSession shortcut and the tray).
//
// The popup's page TAKES the shot when it is asked to paint compose, rather
// than being sent it: a page that is still booting, or reloading for a
// deploy, would miss a message, and the screenshot would be lost. The shot is
// held for a minute and handed out once.
//
// The app in front when the shortcut was pressed rides along. The composer
// reads it as a hint of which workspace the screenshot is about.
//
// Policy only, so it can be tested without an Electron app: main.js gives it
// the system's region picker, the front app's name and the popup.

function createComposeShot({ capture, frontApp, show, now = Date.now, ttlMs = 60_000 }) {
  let pending = null;
  let capturing = false;

  return {
    // The shortcut or the menu item. One picker at a time: a second press
    // while the first is still open does nothing.
    async start() {
      if (capturing) return false;
      capturing = true;
      try {
        // Read before the picker takes the screen.
        const app = await frontApp().catch(() => null);
        const image = await capture();
        if (!image) return false; // Esc in the picker: nothing opens
        pending = { image, app: app || null, at: now() };
        show();
        return true;
      } finally {
        capturing = false;
      }
    },
    // A picture someone else took (the agent box's Look): held the same way
    // and the popup opened. `personal` starts the session as the person's
    // own, whatever app the picture shows.
    hold({ image, app = null, personal = false }) {
      if (!image) return false;
      pending = { image, app, personal: personal === true, at: now() };
      show();
      return true;
    },
    // The popup's page asks as it paints compose. Null when there is none, or
    // the one held has gone stale (the page never came up to take it).
    take() {
      const shot = pending;
      pending = null;
      if (!shot || now() - shot.at > ttlMs) return null;
      return shot.personal ? { image: shot.image, app: shot.app, personal: true } : { image: shot.image, app: shot.app };
    },
  };
}

module.exports = { createComposeShot };
