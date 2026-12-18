// main.js's wiring of the client certificate (clientCertificate.js holds the
// rules, clientCertificateWindow.js the windows): the app-level
// `select-client-certificate` answer, the one place a failed handshake over a
// certificate is said out loud, and the menu action.
//
// It registers nothing unless a self-hosted server is chosen, so a codecast.sh
// run keeps Electron's behaviour to the letter. In a self-hosted run only the
// app's own windows (the default session) are ever answered with a certificate.
const { originOf } = require("./accessHeaders");
const { createClientCertSelector, isClientCertError } = require("./clientCertificate");
const { askCertificate, createCertEditor } = require("./clientCertificateWindow");

function installClientCertificates({ app, BrowserWindow, dialog, session, settings, relaunch, customServer }) {
  const editor = createCertEditor({ dialog, settings, relaunch, customServer });
  if (!customServer) return editor;

  const selector = createClientCertSelector({
    settings,
    customServer,
    // The app's windows run in the default session. A browser pane (persist:browser-pane) and an installed app (persist:app-<slug>) do not.
    isAppSession: (contents) => Boolean(session?.defaultSession) && contents?.session === session.defaultSession,
    ask: (origin, candidates) => askCertificate(BrowserWindow, { origin, candidates }),
    tell: ({ message, detail }) => void dialog.showMessageBox({ type: "warning", message, detail, buttons: ["OK"] }).catch(() => {}),
  });
  app.on("select-client-certificate", (event, contents, url, list, callback) => {
    selector.handle(event, url, list, callback, contents);
  });
  // A server that turns the certificate down ends the page's load with one of these: name the server and the setting.
  app.on("web-contents-created", (_event, contents) => {
    contents.on("did-fail-load", (_e, errorCode, _desc, validatedURL, isMainFrame) => {
      if (!isMainFrame || !isClientCertError(errorCode)) return;
      const origin = originOf(validatedURL);
      if (origin) selector.failed(origin);
    });
  });
  return editor;
}

module.exports = { installClientCertificates };
