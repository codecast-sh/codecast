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

A `cast-canvas` block is a web page of your own, drawn inline in the message at full width and height. Whatever a browser can show, you can put in front of the person: HTML, CSS, SVG, JavaScript, WebGL, a fragment or a whole document. Reach for it whenever seeing or trying something beats reading about it, in a reply or a `cast decide` card, and keep prose for what words say better.

```cast-canvas
<div data-canvas-title="Its name"> … </div>
<script type="module"> … </script>
```

**The form is yours to choose.** Start from what this subject looks like and how it behaves: a model to turn, a simulation to run, a working mockup, an annotated drawing, a map, a timeline, a small tool, a plain chart, or something nobody has a name for. Give it the size, the layout and the look it deserves.

**It runs sandboxed.** Libraries load from jsdelivr, unpkg, cdnjs and esm.sh (`import * as THREE from "https://esm.sh/three"`), fonts from Google Fonts, and nothing else does, so put your data inline. Upload pictures with `cast image <file-or-url>`, which prints a stable URL; a local path (`/tmp/…`) never loads.

**There to use when they help:** colors that follow the reader's light or dark theme (`var(--sol-text)`, `-text-muted`, `-card`, `-bg-alt`, `-border`, `-blue/green/yellow/red/magenta/cyan/orange/violet`), tabs (`<div class="cast-tabs"><section data-tab="Label">…</section></div>`), sortable tables (`<table class="cast-table">`), tooltips (`data-tip="text"`) and Observable Plot charts (`<div class="cast-chart" data-spec='{"marks":[{"type":"barY","data":[…],"x":"label","y":"value"}]}'></div>`).

Publish a page (`cast publish`) when the result needs its own link, live data or shared state. `cast guide visual` has the detail.
<!-- cast @VERSION@ -->
<!-- /codecast-visual -->
