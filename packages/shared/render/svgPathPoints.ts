// The points an svg path passes through or is steered by (its end points and
// control points), in the path's own units. Enough to say whether a drawing
// sits inside its viewBox: a curve never leaves the hull of its control
// points, and an arc is taken at its end points.

const COMMAND_ARITY: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };
const TOKEN = /([MmLlHhVvCcSsQqTtAaZz])|(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)|[\s,]+/gy;

export function svgPathPoints(d: string): [number, number][] {
  const points: [number, number][] = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let cmd = "";
  let args: number[] = [];
  const flush = () => {
    const rel = cmd === cmd.toLowerCase();
    const lower = cmd.toLowerCase();
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    const at = (px: number, py: number) => points.push([px, py]);
    if (lower === "z") {
      x = startX;
      y = startY;
      at(x, y);
    } else if (lower === "h" || lower === "v" || lower === "a") {
      if (lower === "h") x = ox + args[0];
      else if (lower === "v") y = oy + args[0];
      else { x = ox + args[5]; y = oy + args[6]; }
      at(x, y);
    } else {
      // Every other command is pairs of coordinates: control points, then the end.
      for (let i = 0; i < args.length; i += 2) at(ox + args[i], oy + args[i + 1]);
      x = ox + args[args.length - 2];
      y = oy + args[args.length - 1];
      if (lower === "m") { startX = x; startY = y; }
    }
    args = [];
  };
  let m: RegExpExecArray | null;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < d.length) {
    // An arc's two flags are single digits that may run into the next number ("a1 1 0 011 1").
    if (cmd.toLowerCase() === "a" && (args.length === 3 || args.length === 4)) {
      const flag = /[\s,]*([01])/y;
      flag.lastIndex = TOKEN.lastIndex;
      const f = flag.exec(d);
      if (f) {
        args.push(Number(f[1]));
        TOKEN.lastIndex = flag.lastIndex;
        continue;
      }
    }
    m = TOKEN.exec(d);
    if (m === null) break;
    if (m[1]) {
      cmd = m[1];
      if (COMMAND_ARITY[cmd.toLowerCase()] === 0) flush();
    } else if (m[2] !== undefined) {
      args.push(Number(m[2]));
      const arity = COMMAND_ARITY[cmd.toLowerCase()];
      if (args.length === arity) {
        flush();
        // More pairs after a move are lines.
        if (cmd === "m") cmd = "l";
        else if (cmd === "M") cmd = "L";
      }
    }
  }
  if (args.length) throw new Error(`path ends inside a command: ${d.slice(-20)}`);
  return points;
}
