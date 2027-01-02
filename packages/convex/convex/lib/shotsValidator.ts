// A design card's pictures as stored (shared/contracts/designCard DesignShot). A leaf: the schema imports it.
import { v } from "convex/values";

export const shotsValidator = v.array(v.object({ src: v.string(), alt: v.string(), label: v.optional(v.string()), width: v.optional(v.number()), height: v.optional(v.number()) }));
