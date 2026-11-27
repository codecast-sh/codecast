import { diffLines } from "diff";
const o = Array.from({ length: 5000 }, (_, i) => `const a${i} = ${i};`).join("\n");
const n = Array.from({ length: 5000 }, (_, i) => `const b${i} = ${i};`).join("\n");
for (const m of [2000, undefined]) { const s = performance.now(); const r = diffLines(o, n, m ? { maxEditLength: m } : {}); console.log(m, performance.now() - s, r ? r.length : r); }
