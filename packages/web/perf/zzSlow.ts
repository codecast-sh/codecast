const ms = Number(process.env.SLOW);
Bun.plugin({ name: "slow", setup(b) { b.onLoad({ filter: /comments\/CommentDock\.tsx$/ }, async (a) => { console.log("LOAD", performance.now() | 0); await new Promise((r) => setTimeout(r, ms)); console.log("LOADED", performance.now() | 0); return { contents: await Bun.file(a.path).text(), loader: "tsx" }; }); } });
