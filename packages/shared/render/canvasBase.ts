// The look every cast-canvas starts from, whichever way it is drawn: in the
// app's own shadow root (static markup) or in a sandboxed frame (markup with a
// script). One stylesheet, so adding a script never changes how the rest of a
// canvas looks. `root` is the selector for the canvas's outermost box.

const WIDGET_CSS =
  // Tabs
  ".cast-tabs-bar{display:flex;gap:2px;border-bottom:1px solid var(--sol-border);margin-bottom:10px;flex-wrap:wrap}" +
  ".cast-tabs-bar button{appearance:none;background:none;border:none;border-bottom:2px solid transparent;border-radius:0;" +
  "padding:5px 10px;margin-bottom:-1px;font:inherit;font-size:12px;color:var(--sol-text-muted);cursor:pointer}" +
  ".cast-tabs-bar button:hover{color:var(--sol-text)}" +
  ".cast-tabs-bar button[aria-selected=true]{color:var(--sol-text);border-bottom-color:var(--sol-blue)}" +
  ".cast-tabs>section[hidden]{display:none}" +
  // Sortable table
  ".cast-table th{cursor:pointer;user-select:none;white-space:nowrap}" +
  ".cast-table th:hover{color:var(--sol-text)}" +
  ".cast-table th[data-sort]:after{content:' ↑';color:var(--sol-blue)}" +
  ".cast-table th[data-sort=desc]:after{content:' ↓'}" +
  // Tooltips — pure CSS, shown above the element on hover.
  "[data-tip]{position:relative}" +
  "[data-tip]:hover:after{content:attr(data-tip);position:absolute;bottom:calc(100% + 6px);left:50%;" +
  "transform:translateX(-50%);background:var(--sol-bg-highlight);color:var(--sol-text);" +
  "border:1px solid var(--sol-border);border-radius:5px;padding:3px 8px;font-size:11px;line-height:1.4;" +
  "white-space:pre;max-width:280px;z-index:10;pointer-events:none}";

export function canvasBaseCss(root: ":host" | "html"): string {
  return (
    `${root}{display:block;color:var(--sol-text);font-family:var(--font-mono),ui-monospace,monospace;line-height:1.5}` +
    "*{box-sizing:border-box}" +
    "a{color:var(--sol-blue)}" +
    "::selection{background:color-mix(in srgb, var(--sol-blue) 30%, transparent)}" +
    // Charts: force JetBrains Mono everywhere (Plot's HTML swatch legend ships its
    // own inline font; a stylesheet !important overrides it). Scoped to .cast-chart
    // so freeform canvases keep their own typography.
    ".cast-chart,.cast-chart *{font-family:var(--font-mono),ui-monospace,monospace!important}" +
    ".cast-chart figure{margin:0}" +
    ".cast-chart figure>div{margin-bottom:14px!important;color:var(--sol-text-secondary)}" +
    WIDGET_CSS
  );
}
