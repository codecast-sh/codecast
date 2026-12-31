import type { ReactNode } from "react";

// Radix mounts this child only while the content is present, including its
// closing animation. Keep row construction here: each count scans the rail,
// and building JSX in the parent paid that cost even with the menu closed.
export function FilterMenuBody({ children }: { children: () => ReactNode }) {
  return children();
}
