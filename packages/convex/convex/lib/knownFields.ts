import type { GenericValidator } from "convex/values";

// A client newer than this server sends fields the server has no validator for,
// and Convex refuses the whole call over one of them. For a report that should
// land with whatever this server understands (a machine's heartbeat), drop
// those fields first and let the validator judge the rest.

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const holdsFields = (validator: GenericValidator): boolean =>
  validator.kind === "object" || validator.kind === "array" || validator.kind === "record";

/**
 * `value` without the object fields `validator` does not name, at any depth.
 * Each dropped path is added to `dropped` (an array's rows share one path,
 * `profiles[].plan`). Nothing else changes: a wrong type or a missing field
 * stays for the validator to refuse, and so does a union of several object
 * shapes, where which one was meant is not known here.
 */
export function knownFields(validator: GenericValidator, value: unknown, dropped: Set<string>, path = ""): unknown {
  switch (validator.kind) {
    case "object": {
      if (!isPlainObject(value)) return value;
      const out: Record<string, unknown> = {};
      for (const [key, held] of Object.entries(value)) {
        if (held === undefined) continue;
        const at = path ? `${path}.${key}` : key;
        const field = Object.prototype.hasOwnProperty.call(validator.fields, key) ? validator.fields[key] : undefined;
        if (field) out[key] = knownFields(field, held, dropped, at);
        else dropped.add(at);
      }
      return out;
    }
    case "array":
      return Array.isArray(value) ? value.map((row) => knownFields(validator.element, row, dropped, `${path}[]`)) : value;
    case "record":
      return isPlainObject(value)
        ? Object.fromEntries(Object.entries(value).map(([key, held]) => [key, knownFields(validator.value, held, dropped, `${path}.*`)]))
        : value;
    case "union": {
      const shapes = (validator.members as GenericValidator[]).filter(holdsFields);
      return shapes.length === 1 ? knownFields(shapes[0], value, dropped, path) : value;
    }
    default:
      return value;
  }
}
