// "Is this account empty" (accountHolds) reads a list kept by hand, and an
// account it calls empty is removed (accountEmail.confirmAccountConnect). So a
// table indexed by a person has to say here which it is: something the person
// holds, or bookkeeping.
import { expect, test } from "bun:test";
import schema from "../schema";
import { BOOKKEEPING, HELD, PLAIN_USER_FIELDS, USER_REFS } from "./userRefs";

const isPerson = (v: any): boolean => v?.kind === "union" ? v.members.some(isPerson) : v?.kind === "id" && v.tableName === "users";
const tables = Object.entries<any>((schema as any).tables).map(([table, def]) => ({
  table,
  fields: def.validator?.fields ?? {},
  indexes: (def[" indexes"]?.() ?? def.indexes) as Array<{ indexDescriptor: string; fields: string[] }>,
}));
const byPerson = tables.flatMap(({ table, fields, indexes }) =>
  [...new Set(indexes.map((i) => i.fields[0]).filter((f) => isPerson(fields[f])))].map((field) => ({ table, field })));

test("every table indexed by a person is held or bookkeeping", () => {
  expect(byPerson.length).toBeGreaterThan(150);
  const held = new Set(HELD.map((r) => `${r.table}.${r.field}`));
  expect(byPerson.filter((r) => !BOOKKEEPING.has(r.table) && !held.has(`${r.table}.${r.field}`)).map((r) => `${r.table}.${r.field}`)).toEqual([]);
});

test("every listed index exists and starts on its field, and no entry is stale", () => {
  const wrong = [...HELD, ...USER_REFS].filter((r) => r.index !== null
    && tables.find((t) => t.table === r.table)?.indexes.find((i) => i.indexDescriptor === r.index)?.fields[0] !== r.field);
  expect(wrong).toEqual([]);
  expect([...BOOKKEEPING].filter((t) => !byPerson.some((r) => r.table === t))).toEqual([]);
  const fields = tables.find((t) => t.table === "users")!.fields;
  expect([...PLAIN_USER_FIELDS].filter((f) => !(f in fields))).toEqual([]);
});
