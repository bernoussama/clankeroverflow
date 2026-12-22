// Answers label queries with the TypeScript compiler. Protocol: see labels.py.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import ts from "typescript";

const isFunction = (n) => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
const nameOf = (n) =>
  n.name && (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) ? n.name.text : null;

function entries(name, node, add) {
  const bare = (n) => {
    while (ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
    return n;
  };
  node = bare(node);
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.freeze")
    node = node.arguments[0] && bare(node.arguments[0]);
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  for (const p of node.properties) {
    if (!ts.isPropertyAssignment(p) || ts.isComputedPropertyName(p.name)) continue;
    const key = ts.isNumericLiteral(p.name) ? p.name.getText() : p.name.text; // keeps 0x9a
    add(`${name}.${key}`, p.initializer);
    entries(`${name}.${key}`, p.initializer, add);
  }
}

let cached = { file: "" };
function read(file) {
  if (cached.file === file) return cached;
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const functions = new Map();
  const values = new Map();
  const names = new Set();
  const add = (map, key, node) => map.set(key, [...(map.get(key) ?? []), node]);
  for (const s of source.statements) {
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        const name = nameOf(d);
        if (!name || !d.initializer) continue;
        names.add(name);
        if (isFunction(d.initializer)) add(functions, name, d.initializer);
        else {
          add(values, name, d.initializer);
          entries(name, d.initializer, (key, node) => add(values, key, node));
        }
      }
      continue;
    }
    const name = s.name && nameOf(s);
    if (!name) continue;
    names.add(name);
    if (ts.isFunctionDeclaration(s)) add(functions, name, s);
    if (!ts.isClassDeclaration(s)) continue;
    for (const m of s.members) {
      const member = ts.isConstructorDeclaration(m) ? "constructor" : nameOf(m);
      if (!member) continue;
      if (!ts.isPropertyDeclaration(m)) add(functions, `${name}.${member}`, m);
      else if (m.initializer) add(values, `${name}.${member}`, m.initializer);
    }
  }
  return (cached = { file, functions, values, names });
}

function answer({ file, form, name, param }) {
  const { functions, values, names } = read(file);
  if (form === "location") return names.has(name);
  const isValue = ["constant", "field", "entry"].includes(form);
  const found = (isValue ? values : functions).get(name) ?? [];
  if (found.length !== 1) return null;
  const [node] = found;
  if (isValue) return node.getText();
  const params = node.parameters.filter((p) => p.name.getText() !== "this");
  if (form === "params") return params.map((p) => p.name.getText());
  if (form === "default")
    return params.find((p) => p.name.getText() === param)?.initializer?.getText() ?? null;
  const options = params
    .filter((p) => ts.isObjectBindingPattern(p.name))
    .flatMap((p) => p.name.elements)
    .filter((e) => (e.propertyName ?? e.name).getText() === param);
  return options.length === 1 ? (options[0].initializer?.getText() ?? null) : null;
}

for await (const line of createInterface({ input: process.stdin })) {
  console.log(JSON.stringify(answer(JSON.parse(line))));
}
