// The access headers of an installed app from a self-hosted server, sent from
// the app's own partition (electronHost.js) to its page origin and nowhere else.
// The same rule as browser panes (accessHeaders.js installInjection with
// pagesOnly), with the pairs read again on every request: they are the ones
// saved for the app's own server, so a switch of servers never changes them,
// and a removal stops them at once.
//
//  - Exact origin, scheme + host + port, ws and wss counting as http and https.
//    Chromium runs the hook for each leg of a redirect, so a redirect to
//    another origin carries none.
//  - Only for a request a page at that origin made, or the app's own window
//    navigating. A cross-origin iframe, a service worker and a request no page
//    made carry nothing: any of them could read what the page host answers.
//  - The values live in this process's memory, never in a log line, an error or
//    an IPC message, and never reach the page or the renderer.
const { pairsFor, senderMayCarry, urlPatterns } = require("../accessHeaders");

/**
 * Installs the hook on `ses`. `pageOrigin` is the app's page origin and
 * `pairs()` the pairs to send now, or null for none (the hook then adds nothing).
 * Returns whether it installed.
 */
function installAppAccess(ses, { pageOrigin, pairs }) {
  const origins = new Map([[pageOrigin, []]]);
  ses.webRequest.onBeforeSendHeaders({ urls: urlPatterns(origins) }, (details, callback) => {
    const held = pairs();
    if (!held || held.length === 0) return callback({});
    const mine = new Map([[pageOrigin, held]]);
    const rows = senderMayCarry(details, mine, { pagesOnly: true }) ? pairsFor(details.url, mine) : null;
    if (!rows) return callback({});
    const requestHeaders = { ...details.requestHeaders };
    const present = new Set(Object.keys(requestHeaders).map((k) => k.toLowerCase()));
    for (const { name, value } of rows) if (!present.has(name.toLowerCase())) requestHeaders[name] = value;
    callback({ requestHeaders });
  });
  return true;
}

module.exports = { installAppAccess };
