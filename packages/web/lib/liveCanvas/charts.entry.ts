// Declarative charts inside a live canvas: the static canvas's own renderer,
// with Observable Plot loaded from the CDN. Added only to a canvas that draws one.
import { hydrateCharts } from "../castChart";

document.addEventListener("DOMContentLoaded", () => void hydrateCharts(document, document.body.clientWidth - 40));
