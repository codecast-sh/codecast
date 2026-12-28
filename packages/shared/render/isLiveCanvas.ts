// Apart from liveCanvas.ts, which carries the bundled runtime: this much every message needs, that only a live canvas.

/** Whether a canvas has code to run: a script, or a handler on an element. A last script with no end is a canvas still streaming in. */
export function isLiveCanvas(code: string): boolean {
  const script = code.search(/<script[\s>]/i);
  if (script >= 0) return code.toLowerCase().lastIndexOf("</script") > script && !/<script[\s>](?![\s\S]*<\/script)/i.test(code);
  return /<[a-z][^<>]*\son[a-z]+\s*=\s*["']/i.test(code);
}
