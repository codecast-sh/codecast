// Finds the function a name stands for, and says whether one outside this folder reads an address itself. A testkit
// (two dots), so the Convex bundler does not deploy it.
//
// The scan visits only this folder, so `memberHandle(user)` of packages/shared, which answers with the part before the
// @, would pass in silence: the function hands no row back and its own read is never counted. A call to such a function
// is a read where it is called.
import ts from "typescript";
import { ROOT, type Source, type Tree } from "./emailLeaks.tree.testkit";
import { fnOf, isAddressName, isFunctionDecl } from "./emailLeaks.names.testkit";

export type Target = { node: ts.Node; src: Source };

/** The function a name stands for in a file, defined there or imported. */
export function functionNamed(tree: Tree, src: Source, name: string): Target | null {
  const local = src.defs.get(name);
  if (local) return { node: fnOf(local), src };
  const imp = src.imports.get(name);
  return imp ? exportedFunction(tree, imp.file, imp.name, 0) : null;
}

/** The function a file exports under a name: defined there, re-exported (`export { f } from`, `import { f }; export { f }`) or starred (`export * from`). */
function exportedFunction(tree: Tree, file: string, name: string, hop: number): Target | null {
  const other = tree.load(file);
  if (!other || hop > 4) return null;
  const def = other.defs.get(name);
  if (def) return { node: fnOf(def), src: other };
  const again = other.imports.get(name);
  if (again) return exportedFunction(tree, again.file, again.name, hop + 1);
  for (const star of other.stars) {
    const found = exportedFunction(tree, star, name, hop + 1);
    if (found) return found;
  }
  return null;
}

/** The functions a call runs by name: its callee (`f(x)`, `Ns.f(x)`) and any function handed to it (`rows.map(f)`). */
function namedIn(tree: Tree, src: Source, call: ts.CallExpression): Target[] {
  const callee = call.expression;
  const ns = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? src.namespaces.get(callee.expression.text) : undefined;
  const names = [callee, ...call.arguments].filter(ts.isIdentifier).map((id) => functionNamed(tree, src, id.text));
  return [...names, ns ? exportedFunction(tree, ns, (callee as ts.PropertyAccessExpression).name.text, 0) : null].filter((t): t is Target => !!t && isFunctionDecl(t.node));
}

/** Whether a function reads or destructures an address, itself or in a function it calls by name. */
function readsAddress(tree: Tree, target: Target, seen: Set<ts.Node>): boolean {
  if (seen.has(target.node)) return false;
  seen.add(target.node);
  let found = false;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (ts.isPropertyAccessExpression(n)) found = isAddressName(n.name.text);
    else if (ts.isElementAccessExpression(n)) found = ts.isStringLiteralLike(n.argumentExpression) && isAddressName(n.argumentExpression.text);
    else if (ts.isBindingElement(n)) found = isAddressName(((n.propertyName ?? n.name) as ts.Identifier).text ?? "");
    else if (ts.isCallExpression(n)) found = namedIn(tree, target.src, n).some((t) => readsAddress(tree, t, seen));
    if (!found) ts.forEachChild(n, walk);
  };
  ts.forEachChild(target.node, walk);
  return found;
}

/** Whether a call hands something to a function outside this folder that reads an address off it. An address spelled out in the call (`f({ email: u.email })`) is a read already. */
export function sharedAddressRead(tree: Tree, src: Source, call: ts.CallExpression): boolean {
  const spelled = call.arguments.some((a) => ts.isObjectLiteralExpression(a) && a.properties.some((p) => p.name && isAddressName((p.name as ts.Identifier).text ?? "")));
  return !spelled && namedIn(tree, src, call).some((t) => !t.src.path.startsWith(`${ROOT}/`) && readsAddress(tree, t, new Set()));
}
