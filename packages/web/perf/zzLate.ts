const ms = Number(process.env.LATE);
Bun.plugin({ name: "late", setup(b) { b.onLoad({ filter: /components\/(ConversationView|ConversationDiffLayout)\.tsx$/ }, async (a) => {
  const src = await Bun.file(a.path).text(); const from = '() => import("./comments/CommentDock")';
  if (!src.includes(from)) throw new Error("no import");
  return { contents: src.replace(from, `() => new Promise((r) => setTimeout(r, ${ms})).then(() => (console.log("LATE LOAD", performance.now() | 0), import("./comments/CommentDock")))`), loader: "tsx" }; }); } });
