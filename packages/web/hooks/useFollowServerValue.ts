import { useState } from "react";

/**
 * An edit field that starts from a server value and follows it. When the server's value moves (the row echoes a
 * rewrite) and the field still holds what it last showed, it takes the new value. A field the person has edited keeps
 * what they typed. Returns the field's value and its setter.
 */
export function useFollowServerValue(server: string): [string, (next: string) => void] {
  const [value, setValue] = useState(server);
  const [seen, setSeen] = useState(server);
  if (server !== seen) {
    setSeen(server);
    if (value === seen) setValue(server);
  }
  return [value, setValue];
}
