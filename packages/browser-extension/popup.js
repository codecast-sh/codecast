const $ = (id) => document.getElementById(id);

async function refresh() {
  const s = await readBridgeStatus();
  const { bridge } = await chrome.storage.local.get("bridge");
  const d = renderBridgeStatus($("status"), s, (bridge && bridge.port) || CAST_DEFAULT_PORT);
  $("pair").hidden = !d.pair;
  $("reconnect").hidden = !!d.pair || (d.cls !== "state-wait" && d.cls !== "state-bad");
  // Lending a tab means nothing until this profile is connected.
  connected = s.state === "connected";
  if (!connected) $("tab").hidden = true;
  const rows = await Promise.all(
    (s.attached || []).map(async (id) => {
      const t = await chrome.tabs.get(id).catch(() => null);
      if (!t) return null;
      const g = t.groupId >= 0 ? await chrome.tabGroups.get(t.groupId).catch(() => null) : null;
      return { id, title: t.title || t.url || "", group: g };
    }),
  );
  $("tabs").replaceChildren(
    ...rows.filter(Boolean).map((r) => {
      const li = document.createElement("li");
      li.title = "Show this tab";
      li.style.cursor = "pointer";
      li.addEventListener("click", () => chrome.tabs.update(r.id, { active: true }));
      if (r.group) {
        const chip = document.createElement("span");
        chip.className = "group";
        chip.textContent = r.group.title || "cast";
        chip.style.background = GROUP_COLOR_HEX[r.group.color] || GROUP_COLOR_HEX.blue;
        li.appendChild(chip);
      }
      const title = document.createElement("span");
      title.className = "title";
      title.textContent = r.title;
      li.appendChild(title);
      return li;
    }),
  );
}


let connected = false;
$("pair").addEventListener("click", async () => {
  await openSetupPage();
  window.close();
});
$("reconnect").addEventListener("click", async () => {
  await reconnectWorker();
  setTimeout(refresh, 600);
});
$("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
refresh().then(() => refreshTab());
setInterval(refresh, 1500);

// ------------------------------------------------------------- this tab

/**
 * The tab the human is looking at, and what they can do about it:
 * WAIT  an agent handed them a step here  → Continue
 * RUN   an agent drives it                 → Take back
 * LENT  they lent it to agents             → Stop lending
 * AGENT an agent's tab, idle               → Take back
 * —     their own tab                      → Lend to agents
 */
let viewed = null;

async function refreshTab() {
  // `?tab=<id>` shows the popup for one tab when it is opened as a page (screenshots, tests).
  const pinned = Number(new URLSearchParams(location.search).get("tab")) || undefined;
  const [active] = pinned ? [await chrome.tabs.get(pinned).catch(() => undefined)] : await chrome.tabs.query({ active: true, currentWindow: true });
  const box = $("tab");
  if (!connected || !active || active.id === undefined) return void (box.hidden = true);
  const t = await askWorker({ op: "tab-state", tabId: active.id });
  if (!t || t.error || t.gone) return void (box.hidden = true);
  viewed = t;
  const role = t.handoff && t.handoff.state === "waiting" ? "waiting" : t.attached ? "running" : t.lent ? "lent" : t.owned ? "agent" : "human";
  const view = {
    waiting: { badge: "WAIT", primary: ["Continue", "tab-continue"], secondary: ["Take back", "tab-take-back"] },
    running: { badge: "RUN", primary: ["Take back", "tab-take-back"] },
    lent: { badge: "LENT", primary: ["Stop lending", "tab-unlend"] },
    agent: { badge: "AGENT", primary: ["Take back", "tab-take-back"] },
    human: { badge: "YOURS", primary: t.lendable ? ["Lend to agents", "tab-lend"] : null },
  }[role];
  box.hidden = false;
  box.dataset.role = role;
  box.querySelector("[data-badge]").textContent = view.badge;
  box.querySelector("[data-name]").textContent = t.title;
  renderHandoffSession($("session"), role === "waiting" ? t.handoff.session : null);
  box.querySelector("[data-ask]").textContent = role === "waiting" ? t.handoff.text : "";
  setButton($("primary"), view.primary);
  setButton($("secondary"), view.secondary);
}

function renderHandoffSession(el, s) {
  if (!s || typeof s !== "object" || !s.title) return void (el.hidden = true);
  el.hidden = false;
  el.disabled = !s.clickable;
  el.title = s.clickable ? "Open session in Codecast" : "";
  el.querySelector("[data-session-title]").textContent = s.title;
  el.querySelector("[data-session-arrow]").hidden = !s.clickable;
  const roleEl = el.querySelector("[data-session-role]");
  roleEl.hidden = !s.roleLabel;
  roleEl.textContent = s.roleLabel || "";
  const taskEl = el.querySelector("[data-session-task]");
  taskEl.hidden = !s.task;
  taskEl.textContent = s.task || "";
  const idEl = el.querySelector("[data-session-id]");
  idEl.hidden = !s.shortId;
  idEl.textContent = s.shortId || "";
  el.querySelector("[data-session-meta]").hidden = !s.roleLabel && !s.task && !s.shortId;
}

$("session").addEventListener("click", async () => {
  if (!viewed || !viewed.handoff || !viewed.handoff.session || !viewed.handoff.session.clickable) return;
  await askWorker({ op: "tab-open-session", tabId: viewed.tabId });
  window.close();
});

function setButton(button, spec) {
  button.hidden = !spec;
  if (!spec) return;
  button.textContent = spec[0];
  button.dataset.op = spec[1];
}

for (const id of ["primary", "secondary"]) {
  $(id).addEventListener("click", async (e) => {
    const op = e.currentTarget.dataset.op;
    if (!viewed || !op) return;
    e.currentTarget.disabled = true;
    await askWorker({ op, tabId: viewed.tabId });
    e.currentTarget.disabled = false;
    refreshTab();
  });
}
setInterval(refreshTab, 1500);
