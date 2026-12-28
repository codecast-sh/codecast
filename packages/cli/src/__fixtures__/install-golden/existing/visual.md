# My project

User prose that lives ABOVE every codecast block. An install must leave this
byte-identical.

## Messaging

STALE MESSAGING BODY — a short stand-in for whatever an older CLI wrote here.
Installing the `messaging` snippet must replace this block rather than stack a
second copy under it.
<!-- /codecast-messaging -->

## House rules

A user's own section sitting BETWEEN two codecast blocks. Nothing may move it.

## Referencing objects

STALE REFERENCES BODY — the shared section that ten of the eleven snippets
refresh as a side effect of installing. The one that does not (`visual`) leaves
this text exactly as it stands.
<!-- /codecast-references -->

## Deploy notes

The last user section. It follows the codecast blocks, so anything that cuts a
block by "everything to end of file" destroys this paragraph.

## Visual Canvas

When seeing or trying something beats reading about it, make a `cast-canvas` block the centerpiece of the reply, or of a `cast decide` card when it shows the choices of a question you are asking. It is a small web page of your own, drawn inline in the message and expandable to fullscreen: HTML, CSS, SVG and JavaScript. Keep markdown for ordinary prose, and let the prose around a visual add only what it does not say.

```cast-canvas
<div data-canvas-title="Shown in the header"> … </div>
<script type="module"> … </script>
```

**Let the subject pick the form.** A physical thing can be a 3D model the reader turns; a system, a simulation they run; a tradeoff, sliders that move the result; an algorithm, its steps played through; a place, a map; a design, the working mockup; plain magnitudes, a chart or a few bars. Draw what this subject looks like and how it behaves, at the fidelity the question deserves, and add a control only where moving it teaches something. A still picture is right when there is nothing to try, and a canvas without a script is the lightest to show.

**Scripts** run in a sandbox. Import any library from jsdelivr, unpkg, cdnjs or esm.sh (`import * as THREE from "https://esm.sh/three"`); fonts may come from Google Fonts. No other address loads, so put your data inline. An error shows in the canvas.

**Theme with `--sol-*` tokens**, so it reads in light and dark. Text `--sol-text/-text-muted/-text-dim` · surfaces `--sol-card/-bg-alt/-border` · accents `--sol-blue/green/yellow/red/magenta/cyan/orange/violet` · soft fill `color-mix(in srgb, var(--sol-blue) 14%, transparent)`. Use your own colors where color is the subject.

**Images:** upload with `cast image <file-or-url>`, which prints a stable URL for `<img src>` or `![alt](url)`. Never link local paths (`/tmp/…`); the human's browser cannot read them.

Built in, no script needed: tabs (`<div class="cast-tabs"><section data-tab="Label">…</section></div>`), sortable tables (`<table class="cast-table">`), tooltips (`data-tip="text"`), and charts (`<div class="cast-chart" data-spec='{"marks":[{"type":"barY","data":[…],"x":"label","y":"value"}]}'></div>`, any Observable Plot mark or transform by name).

Publish a page instead (`cast publish`) when the result needs its own link, live data, or shared state. `cast guide visual` covers scripts, images, charts and pages in detail.
<!-- cast @VERSION@ -->
<!-- /codecast-visual -->
