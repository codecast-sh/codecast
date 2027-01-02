// The bar over the gallery: which screen, look, theme and pane width, all in this page's own address, so every view can
// be linked. The screen itself is ./app.html in a frame as wide as the pane, which gives the app a real narrow window.
//   ?view=change.live&look=modern&mode=dark&w=390      (&at=/tasks/ct-4201 once a link inside has been followed)
import { addressOf, LOOKS, VIEWS } from "./catalogue";

const WIDTHS = [["Full", ""], ["1280", "1280"], ["1024", "1024"], ["768", "768"], ["390", "390"]] as const;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const params = () => new URLSearchParams(document.location.search);
let frame: HTMLIFrameElement | null = null;

/** Puts a choice in the address. The page keeps whatever else it was opened with. */
function go(next: Record<string, string | null>, { reload = true } = {}) {
  const p = params();
  for (const [k, v] of Object.entries(next)) v ? p.set(k, v) : p.delete(k);
  try { document.defaultView!.history.replaceState(null, "", `?${p}`); } catch { return void document.location.assign(`?${p}`); }
  draw(reload);
}

function buttons(id: string, choices: ReadonlyArray<readonly [string, string]>, chosen: string, pick: (value: string) => void) {
  $(id).replaceChildren(...choices.map(([label, value]) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.setAttribute("aria-pressed", String(value === chosen));
    b.onclick = () => pick(value);
    return b;
  }));
}

function draw(reload: boolean) {
  const { view, look, mode, at } = addressOf(document.location.search);
  const w = WIDTHS.find(([, v]) => v === (params().get("w") ?? ""))?.[1] ?? "";
  $<HTMLSelectElement>("view").value = view.id;
  document.title = `${view.group}: ${view.label}`;
  buttons("look", LOOKS.map((l) => [l[0]!.toUpperCase() + l.slice(1), l]), look, (v) => go({ look: v }));
  buttons("mode", [["Light", "light"], ["Dark", "dark"]], mode, (v) => go({ mode: v }));
  buttons("width", WIDTHS, w, (v) => go({ w: v }, { reload: false }));
  $("stage").classList.toggle("sized", !!w);
  if (reload || !frame) {
    const q = new URLSearchParams({ view: view.id, look, mode, ...(at ? { at } : {}) });
    const next = document.createElement("iframe");
    next.title = "The screen";
    next.src = `./app.html?${q}`;
    $("stage").replaceChildren(next);
    frame = next;
  }
  frame.style.maxWidth = w ? `${w}px` : "";
}

const select = $<HTMLSelectElement>("view");
for (const group of new Set(VIEWS.map((v) => v.group))) {
  const g = document.createElement("optgroup");
  g.label = group;
  g.append(...VIEWS.filter((v) => v.group === group).map((v) => new Option(v.label, v.id)));
  select.append(g);
}
const show = (id: string) => go({ view: id, at: null });
select.onchange = () => show(select.value);
const step = (by: number) => () => show(VIEWS[(VIEWS.findIndex((v) => v.id === select.value) + by + VIEWS.length) % VIEWS.length]!.id);
$("prev").onclick = step(-1);
$("next").onclick = step(1);
// A link followed inside changes what is on screen, so it changes the address too.
window.addEventListener("message", (e) => { if (e.source === frame?.contentWindow && e.data?.sample === "at") go({ at: e.data.at }, { reload: false }); });
draw(true);
