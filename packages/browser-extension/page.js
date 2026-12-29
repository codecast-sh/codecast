/**
 * The in-page half of the bridge, injected by the worker (chrome.scripting,
 * top frame only) into tabs agents use, never into the human's other tabs.
 * Runs in this extension's isolated world: a page cannot read its variables,
 * wrap its functions or see its listeners.
 *
 * Two jobs, keyed on the state the worker sends:
 *
 * - "running": an agent holds the tab. Other extensions' injected frames and
 *   password-manager hosts make Chrome refuse debugger commands ("Cannot
 *   access a chrome-extension:// URL of different extension") or drop the
 *   session, so they are removed now and as they reappear.
 *
 * - "waiting": an agent handed the page to the human (a sign-in, a 2FA code,
 *   a payment). A card says what to do, with one Continue button. Nothing is
 *   evicted then, so the human's password manager works. The card lives in a
 *   closed shadow root on an element with no id, class or data attribute, in
 *   the top layer (a manual popover), and is put back when the page removes,
 *   hides or restyles it. Only a click the browser marks isTrusted completes
 *   the handoff: a page can neither reach the button nor forge the click.
 *
 * Any other state removes everything this script added.
 */
(() => {
  if (globalThis.__castPage) return;
  globalThis.__castPage = true;

  let state = { state: "idle" };
  let host = null;
  let root = null;
  let observer = null;
  let completing = null;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.op === "page-state") {
      state = msg.status || { state: "idle" };
      completing = null;
      render();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.op === "evict") {
      sendResponse({ removed: state.state === "waiting" ? 0 : evict(document) });
      return false;
    }
    return false;
  });
  // A navigation reloaded this script: ask what the tab is doing now.
  chrome.runtime.sendMessage({ op: "page-ready" }).catch(() => {});

  function render() {
    if (state.state === "waiting" && state.handoff) showCard();
    else removeCard();
    if (state.state === "running") evict(document);
    watch();
  }

  /** One observer for both jobs; it sees only this world's view and the page cannot disconnect it. */
  function watch() {
    const needed = state.state === "running" || (state.state === "waiting" && host);
    if (!needed) {
      if (observer) observer.disconnect();
      observer = null;
      return;
    }
    if (observer || !document.documentElement) return;
    observer = new MutationObserver(() => {
      if (state.state === "running") evict(document);
      else if (state.state === "waiting" && host) raise();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden", "popover", "open"] });
  }

  // ------------------------------------------------------------ eviction

  /**
   * Removes other extensions' frames and password-manager hosts from the
   * document and the open shadow roots inside it. 1Password keeps its UI in
   * closed shadow roots under its own custom elements, so the host goes.
   */
  function evict(start) {
    const own = `chrome-extension://${chrome.runtime.id}`;
    const foreign = (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag.startsWith("com-1password-") || el.hasAttribute("data-onepassword-extension") || el.hasAttribute("data-lastpass-root") || (el.id || "").startsWith("bitwarden-")) return true;
      if (tag !== "iframe" && tag !== "frame" && tag !== "object" && tag !== "embed") return false;
      const src = el.getAttribute("src") || el.getAttribute("data") || "";
      return /^chrome-extension:\/\//i.test(src) && !src.startsWith(own);
    };
    let removed = 0;
    const visit = (node) => {
      for (const el of Array.from(node.querySelectorAll("*"))) {
        if (el === host || !node.contains(el)) continue;
        if (foreign(el)) {
          el.remove();
          removed++;
        } else if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    if (start && start.querySelectorAll) visit(start);
    return removed;
  }

  // ---------------------------------------------------------------- card

  function showCard() {
    if (!document.documentElement) {
      document.addEventListener("DOMContentLoaded", render, { once: true });
      return;
    }
    if (!host) create();
    const sessionEl = root.getElementById("session");
    const sv = state.handoff.session;
    if (sv && typeof sv === "object" && sv.title) {
      sessionEl.hidden = false;
      sessionEl.disabled = !sv.clickable;
      sessionEl.dataset.link = sv.clickable ? "1" : "0";
      sessionEl.title = sv.clickable ? "Open session in Codecast" : "";
      root.getElementById("session-title").textContent = sv.title;
      root.getElementById("session-arrow").hidden = !sv.clickable;
      const roleEl = root.getElementById("session-role");
      roleEl.hidden = !sv.roleLabel;
      roleEl.textContent = sv.roleLabel || "";
      const taskEl = root.getElementById("session-task");
      taskEl.hidden = !sv.task;
      taskEl.textContent = sv.task || "";
      const idEl = root.getElementById("session-id");
      idEl.hidden = !sv.shortId;
      idEl.textContent = sv.shortId || "";
      root.getElementById("session-meta").hidden = !sv.roleLabel && !sv.task && !sv.shortId;
    } else {
      sessionEl.hidden = true;
    }
    root.getElementById("message").textContent = state.handoff.text || "Finish this step, then continue.";
    root.getElementById("origin").textContent = location.host || location.href;
    const button = root.getElementById("continue");
    const busy = completing === state.handoff.id;
    button.disabled = busy;
    button.textContent = busy ? "Continuing…" : "Continue";
    raise();
  }

  function removeCard() {
    if (host) host.remove();
    host = null;
    root = null;
  }

  /** Back in the document and the top layer, with nothing the page set on it. */
  function raise() {
    if (!host || !document.documentElement) return;
    for (const name of host.getAttributeNames()) if (name !== "popover") host.removeAttribute(name);
    if (host.getAttribute("popover") !== "manual") host.setAttribute("popover", "manual");
    if (host.parentNode !== document.documentElement) document.documentElement.append(host);
    try {
      if (!host.matches(":popover-open")) host.showPopover();
    } catch {
      // A modal dialog can refuse the top layer; the card still sits above the page.
    }
  }

  const MARK_SVG = `<svg class="mark" width="16" height="13" viewBox="290 340 440 340" aria-hidden="true">
    <path class="c" d="M484.642334,414.398438 C441.085785,414.100739 407.961426,431.836365 389.038177,470.938019 C359.991791,530.957275 397.919464,599.922302 462.212036,610.452393 C488.377197,614.737732 512.859131,609.315125 534.993835,594.283020 C536.985901,592.930176 538.769653,590.998291 541.395325,590.790649 C542.830750,592.057068 542.358704,593.648865 542.360229,595.064209 C542.383118,615.894470 542.245728,636.725830 542.454224,657.553894 C542.495239,661.645569 540.944946,663.478516 537.347595,664.804260 C457.310547,694.300720 365.884827,658.371399 330.527679,577.853210 C318.822357,551.196838 314.364532,523.336731 317.783875,494.457825 C326.474518,421.058838 381.311096,368.253448 444.614929,354.822266 C476.047852,348.153107 507.120667,349.994629 537.405273,361.541992 C541.135986,362.964569 542.456543,364.823730 542.420715,368.821503 C542.237122,389.316772 542.366028,409.814758 542.335571,430.311707 C542.333191,431.888306 542.886780,433.635895 541.039673,435.579559 C524.470764,423.311615 505.857056,415.935822 484.642334,414.398438z"/>
    <path class="arrow" d="M595.160889,540.159180 C602.995361,532.661072 610.436890,525.255066 618.219727,518.227051 C621.594788,515.179443 621.862915,513.288818 618.369263,510.015167 C605.976135,498.402374 593.950073,486.398682 581.638672,474.697052 C578.746277,471.947968 577.631470,469.026062 577.653381,465.050171 C577.786804,440.902161 577.692810,416.752869 577.674988,392.604004 C577.673828,390.969238 577.674927,389.334503 577.674927,387.822937 C580.475952,386.927032 581.524963,388.753571 582.754211,389.949341 C611.163818,417.584045 639.573853,445.218567 667.919434,472.919006 C680.901062,485.605255 693.661133,498.519287 706.712463,511.132599 C709.948914,514.260376 709.647461,516.128052 706.514099,519.115662 C674.820679,549.334167 643.279907,579.712769 611.649353,609.997375 C601.908936,619.323242 592.027832,628.502197 582.202148,637.738831 C581.252808,638.631287 580.419067,639.758240 578.788452,639.713379 C577.032288,638.391235 577.739929,636.409241 577.736206,634.708374 C577.682861,610.393066 577.748169,586.077332 577.625610,561.762512 C577.608215,558.319458 578.534119,555.799866 581.153076,553.487549 C585.892944,549.302612 590.338135,544.783875 595.160889,540.159180z"/>
  </svg>`;

  const ARROW_SVG = `<svg id="session-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M7 17L17 7"/><path d="M9 7h8v8"/>
  </svg>`;

  function create() {
    host = document.createElement("div");
    host.setAttribute("popover", "manual");
    root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>${STYLE}</style>
      <div id="card" role="dialog" aria-labelledby="title" aria-describedby="message">
        <div id="head">
          <span id="dot"></span>
          <span id="title">Your turn</span>
          <span id="brand">${MARK_SVG}<span>codecast</span></span>
        </div>
        <button id="session" type="button" hidden>
          <span id="session-top">
            <span id="session-title"></span>
            ${ARROW_SVG}
          </span>
          <span id="session-meta" hidden>
            <span id="session-role" hidden></span>
            <span id="session-task" hidden></span>
            <span id="session-id" hidden></span>
          </span>
        </button>
        <p id="message"></p>
        <div id="foot"><span id="origin"></span><button id="continue" type="button">Continue</button></div>
      </div>`;
    root.getElementById("session").addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      const h = state.handoff;
      if (!h || !h.id || !h.session || !h.session.clickable) return;
      chrome.runtime.sendMessage({ op: "handoff-open-session", id: h.id }).catch(() => {});
    });
    root.getElementById("continue").addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      const id = state.handoff && state.handoff.id;
      if (!id || completing === id) return;
      completing = id;
      showCard();
      chrome.runtime.sendMessage({ op: "handoff-done", id }).catch(() => {
        completing = null;
        showCard();
      });
    });
    // The page can close the popover (hidePopover); open it again while the handoff waits.
    host.addEventListener("toggle", () => {
      if (state.state === "waiting" && host) setTimeout(raise, 0);
    });
  }

  /* Mirrors packages/browser-extension/brand.css & packages/web/app/globals.css (Solarized cream / deep teal + JetBrains Mono + coral mark). */
  const STYLE = `
    :host { all: initial !important; position: fixed !important; inset: auto 16px 16px auto !important; margin: 0 !important;
      padding: 0 !important; border: 0 !important; background: transparent !important; overflow: visible !important;
      display: block !important; visibility: visible !important; opacity: 1 !important; transform: none !important;
      width: auto !important; height: auto !important; max-width: none !important; max-height: none !important; z-index: 2147483647 !important;
      color-scheme: light dark;
      --bg: #fbf5e2; --card: #ffffff; --card-hover: #fffdf6;
      --line: color-mix(in srgb, #93a1a1 50%, transparent); --line-soft: color-mix(in srgb, #93a1a1 28%, transparent);
      --text: #002b36; --muted: #586e75; --logo-c: #444444;
      --coral: #e86c5d; --coral-hover: #d85a4b; --cyan: #2aa198;
      --shadow: 0 1px 0 rgba(0,43,54,.06), 0 18px 44px -16px rgba(0,43,54,.34);
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }
    @media (prefers-color-scheme: dark) {
      :host {
        --bg: #002b36; --card: #08404e; --card-hover: #0a4c5d;
        --line: color-mix(in srgb, #586e75 65%, transparent); --line-soft: color-mix(in srgb, #586e75 38%, transparent);
        --text: #fdf6e3; --muted: #a8b7b7; --logo-c: #93a1a1;
        --shadow: 0 1px 0 rgba(0,0,0,.35), 0 22px 48px -14px rgba(0,0,0,.65);
      }
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    #card { position: relative; overflow: hidden; width: 360px; max-width: calc(100vw - 32px);
      padding: 13px 15px 13px 18px; border-radius: 12px;
      background:
        radial-gradient(85% 60% at 0% 0%, color-mix(in srgb, var(--coral) 10%, transparent), transparent 72%),
        var(--bg);
      color: var(--text); border: 1px solid var(--line); box-shadow: var(--shadow);
      font: 12.5px/1.5 var(--font-mono); -webkit-font-smoothing: antialiased; }
    #card::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 3.5px; background: var(--coral); }
    #head { display: flex; align-items: center; gap: 8px; }
    #dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--coral);
      box-shadow: 0 0 0 0 color-mix(in srgb, var(--coral) 45%, transparent);
      animation: breathe 1.8s ease-in-out infinite; }
    @keyframes breathe {
      0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--coral) 45%, transparent); }
      50% { box-shadow: 0 0 0 6px transparent; }
    }
    @media (prefers-reduced-motion: reduce) { #dot { animation: none; } }
    #title { font-weight: 600; font-size: 12.5px; letter-spacing: -0.01em; color: var(--text); }
    #brand { margin-left: auto; display: inline-flex; align-items: center; gap: 5px;
      font-weight: 600; font-size: 11px; letter-spacing: -0.02em; color: var(--muted); }
    .mark { display: block; flex: none; }
    .mark .c { fill: var(--logo-c); }
    .mark .arrow { fill: var(--coral); }

    #session { all: unset; box-sizing: border-box; display: grid; gap: 5px; width: 100%;
      margin-top: 10px; padding: 8px 10px; border-radius: 8px;
      background: var(--card); border: 1px solid var(--line); text-align: left;
      transition: background 140ms ease, border-color 140ms ease, transform 120ms ease; }
    #session[data-link="1"] { cursor: pointer; }
    #session[data-link="1"]:hover { background: var(--card-hover); border-color: color-mix(in srgb, var(--coral) 62%, var(--line)); }
    #session[data-link="1"]:active { transform: translateY(1px); }
    #session[data-link="1"]:focus-visible { outline: 2px solid var(--coral); outline-offset: 2px; }
    #session-top { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
    #session-title { flex: 1; min-width: 0; font-size: 12px; font-weight: 600; line-height: 1.35; color: var(--text);
      overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
    #session-arrow { flex: none; margin-top: 2px; color: var(--muted); transition: color 140ms ease, transform 140ms ease; }
    #session[data-link="1"]:hover #session-arrow { color: var(--coral); transform: translate(1.5px, -1.5px); }
    #session-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; font-size: 10.5px; line-height: 1.3; }
    #session-role { display: inline-flex; align-items: center; max-width: 100%; padding: 1px 6px; border-radius: 4px;
      background: color-mix(in srgb, var(--cyan) 14%, transparent);
      border: 1px solid color-mix(in srgb, var(--cyan) 36%, transparent);
      color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #session-task { color: var(--muted); font-weight: 500; }
    #session-id { color: var(--muted); }

    #message { margin: 10px 0 12px; font-size: 12.5px; line-height: 1.52; color: var(--text);
      white-space: pre-wrap; overflow-wrap: anywhere; }
    #foot { display: flex; align-items: center; gap: 10px; padding-top: 10px; border-top: 1px solid var(--line-soft); }
    #origin { flex: 1; min-width: 0; font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #continue { all: unset; cursor: pointer; flex: none; padding: 6px 14px; border-radius: 7px;
      background: var(--coral); color: #ffffff; font-weight: 600; font-size: 12px; letter-spacing: -0.01em;
      transition: background 140ms ease, transform 120ms ease; }
    #continue:hover { background: var(--coral-hover); }
    #continue:active { transform: translateY(1px); }
    #continue:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
    #continue:disabled { opacity: .6; cursor: default; transform: none; }`;
})();
