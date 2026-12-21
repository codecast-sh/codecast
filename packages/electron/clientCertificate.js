// The client certificate (mTLS identity) the desktop app presents to a
// self-hosted server whose proxy asks for one (nginx ssl_verify_client,
// Cloudflare Access mTLS, Caddy client auth).
//
// Chromium answers the server's request from the OS store (the macOS keychain,
// the Windows certificate store, NSS on Linux) and tells the app through
// Electron's app-level `select-client-certificate`. Left alone, Electron takes
// the first certificate the store offers, which with several identities in the
// keychain is a guess that can change. This module makes it a choice the
// person owns: the app picks the identity once, remembers it per server origin
// in settings.json (`customServerCert`), and answers with it every time after.
//
// It answers only for the origins of the self-hosted server this run loads:
// its web address, and the Convex address when the person gave one under
// Access Headers (a self-hosted web app and its Convex backend are usually two
// hosts), and only for web contents in the app's own session, the one its
// windows use. A browser pane and an installed app each have a session of
// their own, so they never get a certificate and never see the picker: a
// third-party page there cannot ride the person's identity into the proxy with
// an image, a form post or a no-cors fetch aimed at the server. In a
// self-hosted run every such request is answered with no certificate
// (`callback()`), because Electron's own default for an unhandled event is the
// store's first certificate.
//
// The session is the boundary, not the page that asked. The certificate is
// asked for during the TLS handshake, before a navigation commits, so a window
// loading the server for the first time still reports a blank URL (or the
// local page it is leaving) then. And Chromium keeps the answer per session
// and host, so any page in a session reuses it once given. The app's windows
// open other sites in the system browser, so the session holds the server's
// pages only. The same event serves every request in the session, so one
// remembered identity covers the windows and the live-query socket alike.
//
// What is stored is which certificate (its fingerprint, with its subject and
// issuer for display), never the certificate or any key: the private key stays
// in the OS store. The fingerprint is the certificate's own, so a renewed
// certificate has a new one: the remembered identity is then no longer among
// the candidates, and the app asks again and remembers the new pick. It asks
// even when the store offers a single certificate: an unrelated identity (a
// corporate one, say) is never sent to a server without the person saying so.
//
// Kept free of electron so it is unit-testable (clientCertificate.test.js);
// main.js supplies the settings file, the picker window and the dialogs.

const { originOf, savedNames } = require("./accessHeaders");

/**
 * The origin of the `url` Electron's `select-client-certificate` gives. In
 * Electron 44 that is the server's `host:port` ("localhost:33013",
 * "[::1]:8443"), not a URL; a full URL is still accepted. A bare host has the
 * https default port, since a client certificate is asked for in a TLS handshake.
 */
function certRequestOrigin(url) {
  const text = String(url ?? "").trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return originOf(text);
  if (!text || /[/?#\\@\s]/.test(text)) return null;
  return originOf(`https://${text}`);
}

/** Chromium's net errors for a TLS handshake that failed over a client certificate (net/base/net_error_list.h). */
const CLIENT_CERT_ERRORS = new Map([
  [-110, "ERR_SSL_CLIENT_AUTH_CERT_NEEDED"],
  [-117, "ERR_BAD_SSL_CLIENT_AUTH_CERT"],
  [-135, "ERR_SSL_CLIENT_AUTH_PRIVATE_KEY_ACCESS_DENIED"],
  [-136, "ERR_SSL_CLIENT_AUTH_CERT_NO_PRIVATE_KEY"],
  [-141, "ERR_SSL_CLIENT_AUTH_SIGNATURE_FAILED"],
]);

const isClientCertError = (code) => CLIENT_CERT_ERRORS.has(code);

/** What identifies a certificate across launches: its fingerprint, else its serial and issuer. Null for an object that is no certificate. */
function certKey(cert) {
  if (!cert || typeof cert !== "object") return null;
  if (typeof cert.fingerprint === "string" && cert.fingerprint) return cert.fingerprint;
  if (typeof cert.serialNumber === "string" && cert.serialNumber) return `${cert.issuerName ?? ""}#${cert.serialNumber}`;
  return null;
}

/** A certificate as the person reads it. Never any key material. */
function describeCert(cert) {
  const text = (v) => (typeof v === "string" ? v : "");
  const expiry = typeof cert?.validExpiry === "number" && cert.validExpiry > 0 ? new Date(cert.validExpiry * 1000) : null;
  return { subject: text(cert?.subjectName), issuer: text(cert?.issuerName), expires: expiry ? expiry.toISOString().slice(0, 10) : "", expired: expiry ? expiry.getTime() < Date.now() : false };
}

/** The origins this run answers for: the custom server, and the Convex address saved with its access headers. Empty without a custom server. */
function certScope({ settings, customServer }) {
  const scope = new Set();
  if (!customServer) return scope;
  scope.add(customServer);
  const { convex } = savedNames({ settings, customServer });
  const convexOrigin = convex ? originOf(convex) : null;
  if (convexOrigin && convexOrigin.startsWith("https://")) scope.add(convexOrigin);
  return scope;
}

/** The identities settings.json remembers for the custom server this run loads, by origin. Never throws. */
function rememberedIdentities({ settings, customServer }) {
  const out = new Map();
  const stored = settings?.customServerCert;
  if (!customServer || !stored || stored.origin !== customServer || !stored.identities || typeof stored.identities !== "object") return out;
  for (const [url, row] of Object.entries(stored.identities)) {
    const origin = originOf(url);
    if (origin && typeof row?.fingerprint === "string" && row.fingerprint) out.set(origin, { fingerprint: row.fingerprint, subject: String(row.subject ?? ""), issuer: String(row.issuer ?? "") });
  }
  return out;
}

/** The settings.json entry that remembers `cert` for `origin`, next to what is already remembered for this server. */
function rememberIdentity({ settings, customServer, origin, cert }) {
  const identities = Object.fromEntries(rememberedIdentities({ settings, customServer }));
  const { subject, issuer } = describeCert(cert);
  identities[origin] = { fingerprint: certKey(cert), subject, issuer };
  return { origin: customServer, identities };
}

/**
 * What to do with a `select-client-certificate` event. `list` is Electron's
 * candidates, `scope` the origins this run answers for, `remembered` a Map of
 * origin to the stored identity.
 *   default  not ours (or no certificate to offer): no certificate is answered
 *   use      ours, and the remembered identity is among the candidates
 *   ask      ours, nothing (valid) remembered, any number of candidates: the person picks
 */
function decide({ url, list, scope, remembered }) {
  const origin = certRequestOrigin(url);
  if (!origin || !scope.has(origin)) return { action: "default" };
  // With an empty store Electron emits no event at all, and the load ends with ERR_BAD_SSL_CLIENT_AUTH_CERT (failedMessage).
  const candidates = (Array.isArray(list) ? list : []).filter((c) => certKey(c));
  if (candidates.length === 0) return { action: "default" };
  const known = remembered.get(origin);
  const match = known ? candidates.find((c) => certKey(c) === known.fingerprint) : null;
  if (match) return { action: "use", origin, cert: match };
  return { action: "ask", origin, candidates };
}

const failedMessage = (origin) => ({
  message: `${origin} did not accept the client certificate`,
  detail: "The server refused the certificate Codecast presented, or no certificate was presented. Check the certificate is installed and has not expired, then choose Codecast > Client Certificate and press Choose Again.",
});

/**
 * The handler for `select-client-certificate`. Pure of electron: `ask(origin,
 * candidates)` resolves to the picked certificate or null, `settings` is
 * settingsFile, `tell(message)` shows a dialog without waiting, and
 * `isAppSession(contents)` says whether the web contents that asked belongs to
 * the app's own windows (its session is the default one). Returns
 * `handle(event, url, list, callback, contents)` and `failed(origin)`, which
 * says once per origin that the server turned the certificate down.
 */
function createClientCertSelector({ settings, customServer, ask, tell, isAppSession }) {
  const pending = new Map();
  const told = new Set();
  const tellOnce = (key, say) => {
    if (told.has(key)) return;
    told.add(key);
    tell(say);
  };

  const state = () => ({ settings: settings.load(), customServer });

  function pick(origin, candidates) {
    // Several windows ask at once at launch: one picker answers them all.
    if (!pending.has(origin)) {
      pending.set(
        origin,
        new Promise((resolve) => resolve(ask(origin, candidates))).finally(() => pending.delete(origin)),
      );
    }
    return pending.get(origin);
  }

  /** Whether `contents` is in the app's own session (see the top of this file for why not its page's URL). */
  function inAppSession(contents) {
    try {
      return Boolean(contents) && isAppSession(contents) === true;
    } catch {
      return false;
    }
  }

  function handle(event, url, list, callback, contents) {
    const verdict = decide({ url, list, scope: certScope(state()), remembered: rememberedIdentities(state()) });
    // Electron's own default is the store's first certificate, so everything that is not answered is refused outright:
    // another origin, a pane or installed app's session, a request with no web contents, no usable candidate.
    if (verdict.action === "default" || !inAppSession(contents)) {
      event.preventDefault();
      callback();
      return { action: "default" };
    }
    event.preventDefault();
    if (verdict.action === "use") {
      callback(verdict.cert);
      return verdict;
    }
    // Remembering is a convenience: a settings file that cannot be written must not leave the handshake waiting for a callback.
    // The certificate still answers, and the choice is asked for again next time.
    const remember = (cert) => {
      try {
        settings.update({ customServerCert: rememberIdentity({ ...state(), origin: verdict.origin, cert }) });
      } catch {}
    };
    pick(verdict.origin, verdict.candidates).then(
      (cert) => {
        // Only one of the candidates Electron offered can answer.
        const chosen = cert && verdict.candidates.find((c) => certKey(c) === certKey(cert));
        if (chosen) remember(chosen);
        callback(chosen ?? undefined);
      },
      () => callback(),
    );
    return verdict;
  }

  return {
    handle,
    failed: (origin) => {
      if (certScope(state()).has(origin)) tellOnce(`failed:${origin}`, failedMessage(origin));
    },
  };
}

module.exports = {
  CLIENT_CERT_ERRORS,
  isClientCertError,
  certKey,
  describeCert,
  certScope,
  rememberedIdentities,
  rememberIdentity,
  decide,
  certRequestOrigin,
  failedMessage,
  createClientCertSelector,
};
