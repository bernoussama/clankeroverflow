import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type * as TreeSitter from "@vscode/tree-sitter-wasm";
import { evaluate } from "./score.ts";
import type { FactKind } from "./score.ts";

type Node = TreeSitter.Node;

export type Language = "python" | "typescript" | "tsx" | "javascript" | "go" | "rust" | "config";

/**
 * How the fact appears in the source:
 * params    names a function takes
 * default   value of a parameter the caller leaves out
 * option    value of a destructured option the caller leaves out (JS/TS)
 * constant  top-level constant
 * field     class attribute
 * entry     one entry of a constant object: `defaults.timeout`, `Config::default().timeout`,
 *           `NewConfig().Timeout`
 * key       scalar in a config file
 * location  file that defines a name
 */
export type Form =
  | "params"
  | "default"
  | "option"
  | "constant"
  | "field"
  | "entry"
  | "key"
  | "location";

export interface Fact {
  kind: FactKind;
  form: Form;
  path: string;
  /** Qualified name: `Client.get`, `Server.Close`, `Builder::new`, `project.requires-python`. */
  name: string;
  /** The parameter or option, for `default` and `option`. */
  param?: string;
  value: string;
}

export interface FileFacts {
  facts: Fact[];
  /** Top-level names defined here, for `location` facts. */
  names: Name[];
}
interface Name {
  name: string;
  exported: boolean;
}

const require = createRequire(import.meta.url);
const { Parser, Language: Grammar } = require("@vscode/tree-sitter-wasm") as typeof TreeSitter;
const WASM = dirname(require.resolve("@vscode/tree-sitter-wasm"));

await Parser.init();
const CODE = ["python", "typescript", "tsx", "javascript", "go", "rust"] as const;
type Code = (typeof CODE)[number];
const parsers = new Map<Code, TreeSitter.Parser>();
for (const language of CODE) {
  const parser = new Parser();
  parser.setLanguage(await Grammar.load(readFileSync(join(WASM, `tree-sitter-${language}.wasm`))));
  parsers.set(language, parser);
}

const EXTENSIONS: Record<string, Language> = {
  py: "python",
  ts: "typescript",
  mts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  go: "go",
  rs: "rust",
};
const CONFIG = /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/;
// Tests, examples, vendored and generated code: nobody saves notes about these.
const SKIPPED =
  /(^|\/)(\.[^/]+|tests?|__tests__|testing|testdata|test_\w+|\w+[-_]tests?|spec|fixtures?|examples?|samples?|docs?|docs_src|website|bench(es|marks?)?|vendor|third[_-]party|node_modules|dist|build|compiled|generated|playgrounds?|sandbox|templates?|migrations|locales?|e2e)\/|(^|\/)(test_[^/]*|conftest)\.py$|(_test\.(py|go)|[.-](test|spec|bench|min|d|pb|gen)\.\w+|\.pb\.go|(^|\/)(tests?|benches)\.rs)$/;

/** Language of a file worth mining, or null. */
export function languageOf(path: string): Language | null {
  if (SKIPPED.test(path)) return null;
  if (CONFIG.test(path)) return "config";
  return EXTENSIONS[/\.(\w+)$/.exec(path)?.[1] ?? ""] ?? null;
}

const MAX_VALUE = 40;

/**
 * Only literals count as behaviour. `5` -> `DEFAULT` may be the same number, and `5` -> `None`
 * may still mean 5 inside the function, so neither proves that anything changed.
 */
export function isLiteral(text: string): boolean {
  if (text.length > MAX_VALUE) return false;
  const wrapped = /^(?:(?:\w+::)*Duration::from_\w+|Some|model\.Duration)\((.*)\)$/.exec(text)?.[1];
  if (wrapped !== undefined) return isLiteral(wrapped);
  return (
    /^(true|false|True|False)$/.test(text) ||
    /^("[^"\\\n]+"|'[^'\\\n]+'|`[^`\\$\n]+`)$/.test(text) ||
    evaluate(text) !== null
  );
}

interface Param {
  name: string;
  /** Default in source form. */
  value?: string;
}
interface Definition {
  name: string;
  /** Null when some parameter has no plain name (patterns, unnamed Go parameters). */
  params: Param[] | null;
  /** Defaults inside a destructured options parameter. */
  options: Param[];
  /** Whether outside code can be expected to use it. */
  exported: boolean;
}
interface Value {
  form: "constant" | "field" | "entry";
  name: string;
  value: string;
}
interface Outline {
  functions: Definition[];
  values: Value[];
  /** Every top-level name, with repeats. */
  names: Name[];
}

const kids = (node: Node | null): Node[] =>
  (node?.namedChildren ?? []).filter((n): n is Node => n !== null && n.type !== "comment");
const field = (node: Node, name: string): Node | null => node.childForFieldName(name);
const textOf = (node: Node | null): string => node?.text ?? "";

function collect(params: (Param | null)[]): Param[] | null {
  return params.every((p) => p !== null) ? params : null;
}

const MAX_ENTRIES = 100; // anything longer is a data table, not a set of defaults

/** Literals inside a constant object, however deeply nested, under dotted names. */
function entries(name: string, object: Node | null, pairs: (n: Node) => [string, Node][]): Value[] {
  if (!object) return [];
  const found = pairs(object)
    .filter(([key]) => /^[\w$-]+$/.test(key))
    .flatMap(([key, value]): Value[] => {
      const nested = entries(`${name}.${key}`, value, pairs);
      return nested.length > 0
        ? nested
        : [{ form: "entry", name: `${name}.${key}`, value: value.text }];
    });
  return found.length > MAX_ENTRIES ? [] : found;
}

const unquoted = (node: Node | null): string => textOf(node).replace(/^(["'])(.*)\1$/, "$2");

/** Python dict and JS object literals, looking through `as const` and `Object.freeze()`. */
function pairsOf(node: Node): [string, Node][] {
  if (["as_expression", "satisfies_expression"].includes(node.type)) return pairsOf(kids(node)[0]!);
  if (node.type === "call_expression" && textOf(field(node, "function")) === "Object.freeze") {
    const inner = kids(field(node, "arguments"))[0];
    return inner ? pairsOf(inner) : [];
  }
  if (node.type !== "object" && node.type !== "dictionary") return [];
  return kids(node)
    .filter((p) => p.type === "pair")
    .map((p) => [unquoted(field(p, "key")), field(p, "value")!]);
}

/** Go composite literals: `Config{A: 1}` and `&Config{A: 1}`. */
function goPairsOf(node: Node): [string, Node][] {
  if (node.type === "unary_expression") return goPairsOf(kids(node)[0]!);
  if (node.type !== "composite_literal") return [];
  return kids(field(node, "body"))
    .filter((e) => e.type === "keyed_element")
    .map((e): [string, Node] => [textOf(field(e, "key")), kids(field(e, "value"))[0]!])
    .filter(([key]) => /^[A-Z]/.test(key)); // exported struct fields, not map keys
}

/** Rust struct expressions: `Config { a: 1, ..other }`. */
function rustPairsOf(node: Node): [string, Node][] {
  if (node.type !== "struct_expression") return [];
  return kids(field(node, "body"))
    .filter((f) => f.type === "field_initializer")
    .map((f) => [textOf(field(f, "field")), field(f, "value")!]);
}

function python(root: Node): Outline {
  const out: Outline = { functions: [], values: [], names: [] };
  const isPublic = (name: string): boolean => !name.startsWith("_") || name === "__init__";
  const param = (p: Node): Param | null | undefined => {
    switch (p.type) {
      case "keyword_separator":
      case "positional_separator":
        return undefined;
      case "identifier":
        return { name: p.text };
      case "default_parameter":
      case "typed_default_parameter":
        return { name: textOf(field(p, "name")), value: textOf(field(p, "value")) };
      case "typed_parameter":
        return param(kids(p)[0]!);
      case "list_splat_pattern":
      case "dictionary_splat_pattern":
        return { name: textOf(kids(p)[0] ?? null) };
      default:
        return null;
    }
  };
  const visit = (node: Node, scope: string[]): void => {
    for (const child of kids(node)) {
      const item = child.type === "decorated_definition" ? field(child, "definition")! : child;
      const name = textOf(field(item, "name"));
      const exported = [...scope, name].every(isPublic);
      const qualified = [...scope, name].join(".");
      if (item.type === "function_definition") {
        const params = collect(
          kids(field(item, "parameters"))
            .map(param)
            .filter((p) => p !== undefined),
        );
        if (scope.length > 0 && ["self", "cls"].includes(params?.[0]?.name ?? "")) params!.shift();
        out.functions.push({ name: qualified, params, options: [], exported });
        if (scope.length === 0) out.names.push({ name, exported });
      } else if (item.type === "class_definition") {
        if (scope.length === 0) out.names.push({ name, exported });
        visit(field(item, "body")!, [...scope, name]);
      } else if (item.type === "expression_statement" && kids(item)[0]?.type === "assignment") {
        const left = field(kids(item)[0]!, "left");
        const right = field(kids(item)[0]!, "right");
        if (left?.type !== "identifier" || !right || !isPublic(left.text)) continue;
        out.values.push({
          form: scope.length > 0 ? "field" : "constant",
          name: [...scope, left.text].join("."),
          value: right.text,
        });
        out.values.push(...entries([...scope, left.text].join("."), right, pairsOf));
      }
    }
  };
  visit(root, []);
  return out;
}

function javascript(root: Node): Outline {
  const out: Outline = { functions: [], values: [], names: [] };
  const readParams = (list: Node | null): Pick<Definition, "params" | "options"> => {
    const options: Param[] = [];
    const param = (p: Node): Param | null | undefined => {
      switch (p.type) {
        case "this":
          return undefined;
        case "identifier":
          return { name: p.text };
        case "assignment_pattern": {
          const inner = param(field(p, "left")!);
          return inner && { ...inner, value: textOf(field(p, "right")) };
        }
        case "required_parameter":
        case "optional_parameter": {
          const inner = param(field(p, "pattern")!);
          const value = field(p, "value");
          return inner && value ? { ...inner, value: value.text } : inner;
        }
        case "rest_pattern":
          return param(kids(p)[0]!);
        case "object_pattern":
          for (const entry of kids(p)) {
            if (entry.type === "object_assignment_pattern") {
              options.push({
                name: textOf(field(entry, "left")),
                value: textOf(field(entry, "right")),
              });
            } else if (entry.type === "pair_pattern") {
              const target = field(entry, "value")!;
              if (target.type !== "assignment_pattern") continue;
              options.push({
                name: textOf(field(entry, "key")),
                value: textOf(field(target, "right")),
              });
            }
          }
          return null;
        default:
          return null;
      }
    };
    const params = collect(
      kids(list)
        .map(param)
        .filter((p) => p !== undefined),
    );
    return { params, options };
  };
  const visit = (item: Node, exported: boolean): void => {
    const name = textOf(field(item, "name"));
    switch (item.type) {
      case "export_statement": {
        const declaration = field(item, "declaration");
        if (declaration) visit(declaration, true);
        break;
      }
      case "function_signature": // TypeScript overload: a repeat of the name marks it ambiguous
      case "function_declaration":
      case "generator_function_declaration":
        out.functions.push({ name, ...readParams(field(item, "parameters")), exported });
        out.names.push({ name, exported });
        break;
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration":
        out.names.push({ name, exported });
        break;
      case "lexical_declaration":
      case "variable_declaration":
        for (const d of kids(item)) {
          const target = field(d, "name");
          const value = field(d, "value");
          if (target?.type !== "identifier" || !value) continue;
          out.names.push({ name: target.text, exported });
          if (["arrow_function", "function_expression"].includes(value.type)) {
            const single = field(value, "parameter"); // `x => ...`
            const read = single
              ? { params: [{ name: single.text }], options: [] }
              : readParams(field(value, "parameters"));
            out.functions.push({ name: target.text, ...read, exported });
          } else if (
            item.type === "lexical_declaration" &&
            textOf(field(item, "kind")) === "const"
          ) {
            out.values.push({ form: "constant", name: target.text, value: value.text });
            out.values.push(...entries(target.text, value, pairsOf));
          }
        }
        break;
      case "class_declaration":
      case "abstract_class_declaration":
        out.names.push({ name, exported });
        for (const member of kids(field(item, "body"))) {
          const key = field(member, "name") ?? field(member, "property");
          const hidden = kids(member).some(
            (n) => n.type === "accessibility_modifier" && n.text !== "public",
          );
          if (!key || hidden || !/^[A-Za-z$][\w$]*$/.test(key.text)) continue;
          const qualified = `${name}.${key.text}`;
          if (["method_definition", "method_signature"].includes(member.type)) {
            out.functions.push({
              name: qualified,
              ...readParams(field(member, "parameters")),
              exported,
            });
          } else if (["public_field_definition", "field_definition"].includes(member.type)) {
            const value = field(member, "value");
            if (value) out.values.push({ form: "field", name: qualified, value: value.text });
          }
        }
    }
  };
  // `export { a }`, `export default a`, `module.exports = { a }` and `exports.a = a`.
  const listed = new Set(
    kids(root)
      .filter(
        (item) =>
          (item.type === "export_statement" && !field(item, "declaration")) ||
          (item.type === "expression_statement" && /^(module\.)?exports\b/.test(item.text)),
      )
      .flatMap((item) => item.descendantsOfType(["identifier", "shorthand_property_identifier"]))
      .map(textOf),
  );
  for (const item of kids(root)) visit(item, false);
  for (const d of [...out.functions, ...out.names])
    d.exported ||= listed.has(d.name.split(".")[0]!);
  return out;
}

function go(root: Node): Outline {
  const out: Outline = { functions: [], values: [], names: [] };
  const isExported = (name: string): boolean => /^[A-Z]/.test(name);
  const readParams = (list: Node | null): Param[] | null =>
    collect(
      kids(list).flatMap((p): (Param | null)[] => {
        const names = p.childrenForFieldName("name").filter((n) => n?.type === "identifier");
        if (names.length === 0) return [null];
        return names.map((n) => (n!.text === "_" ? null : { name: n!.text }));
      }),
    );
  for (const item of kids(root)) {
    const name = textOf(field(item, "name"));
    switch (item.type) {
      case "function_declaration":
        out.functions.push({
          name,
          params: readParams(field(item, "parameters")),
          options: [],
          exported: isExported(name),
        });
        out.names.push({ name, exported: isExported(name) });
        if (/default|config|options/i.test(name)) {
          const last = kids(kids(field(item, "body"))[0] ?? null).at(-1);
          const result = last?.type === "return_statement" ? kids(kids(last)[0] ?? null)[0] : null;
          out.values.push(...entries(`${name}()`, result ?? null, goPairsOf));
        }
        break;
      case "method_declaration": {
        const type = /^\(\s*(?:\w+\s+)?\*?\s*(\w+)/.exec(textOf(field(item, "receiver")))?.[1];
        if (!type) break;
        out.functions.push({
          name: `${type}.${name}`,
          params: readParams(field(item, "parameters")),
          options: [],
          exported: isExported(type) && isExported(name),
        });
        break;
      }
      case "type_declaration":
        for (const spec of kids(item)) {
          const type = textOf(field(spec, "name"));
          if (type) out.names.push({ name: type, exported: isExported(type) });
        }
        break;
      case "const_declaration":
      case "var_declaration": {
        const specs = kids(item).flatMap((s) => (s.type === "var_spec_list" ? kids(s) : [s]));
        for (const spec of specs) {
          const names = spec.childrenForFieldName("name").filter((n) => n?.type === "identifier");
          const values = kids(field(spec, "value"));
          for (const n of names) out.names.push({ name: n!.text, exported: isExported(n!.text) });
          if (names.length === 1 && values.length === 1) {
            out.values.push({ form: "constant", name: names[0]!.text, value: values[0]!.text });
            out.values.push(...entries(names[0]!.text, values[0]!, goPairsOf));
          }
        }
      }
    }
  }
  return out;
}

function rust(root: Node): Outline {
  const out: Outline = { functions: [], values: [], names: [] };
  const isPub = (item: Node): boolean => kids(item).some((n) => n.type === "visibility_modifier");
  const readParams = (list: Node | null): Param[] | null =>
    collect(
      kids(list)
        .filter((p) => !["self_parameter", "attribute_item"].includes(p.type))
        .map((p) => {
          const pattern = field(p, "pattern");
          if (pattern?.type === "identifier")
            return pattern.text === "_" ? null : { name: pattern.text };
          const inner = pattern?.type === "mut_pattern" ? kids(pattern).at(-1) : undefined;
          return inner?.type === "identifier" ? { name: inner.text } : null;
        }),
    );
  const visit = (parent: Node | null, scope: string): void => {
    let conditional = false; // under #[cfg(...)]: may not exist in a given build
    for (const item of kids(parent)) {
      if (item.type === "line_comment" || item.type === "block_comment") continue;
      if (item.type === "attribute_item") {
        conditional ||= /^#\[\s*cfg/.test(item.text);
        continue;
      }
      const skip = conditional;
      conditional = false;
      const name = textOf(field(item, "name"));
      const exported = isPub(item) && !skip;
      switch (item.type) {
        case "function_item":
          if (scope && name === "new") {
            const result = kids(field(item, "body")).at(-1);
            out.values.push(...entries(`${scope}new()`, result ?? null, rustPairsOf));
          }
          out.functions.push({
            name: scope + name,
            params: readParams(field(item, "parameters")),
            options: [],
            exported,
          });
          if (!scope) out.names.push({ name, exported });
          break;
        case "struct_item":
        case "enum_item":
        case "trait_item":
        case "type_item":
          out.names.push({ name, exported });
          break;
        case "const_item":
        case "static_item":
          if (!scope) out.names.push({ name, exported });
          if (!skip)
            out.values.push({
              form: "constant",
              name: scope + name,
              value: textOf(field(item, "value")),
            });
          break;
        case "impl_item": {
          const type = /^\w+/.exec(textOf(field(item, "type")))?.[0];
          if (scope || skip || !type) break;
          const trait = field(item, "trait");
          if (!trait) {
            visit(field(item, "body"), `${type}::`);
          } else if (trait.text === "Default") {
            const make = kids(field(item, "body")).find((n) => n.type === "function_item");
            const result = make && kids(field(make, "body")).at(-1);
            out.values.push(...entries(`${type}::default()`, result ?? null, rustPairsOf));
          }
        }
      }
    }
  };
  visit(root, "");
  return out;
}

const OUTLINERS: Record<Code, (root: Node) => Outline> = {
  python,
  typescript: javascript,
  tsx: javascript,
  javascript,
  go,
  rust,
};

const NOTHING: FileFacts = { facts: [], names: [] };

/** Reads one file as it changes. Reusing the last syntax tree makes long histories affordable. */
export class FileReader {
  private readonly path: string;
  private last: { src: string; tree: TreeSitter.Tree } | null = null;

  constructor(path: string) {
    this.path = path;
  }

  read(src: string): FileFacts {
    const language = languageOf(this.path);
    if (!language) return NOTHING;
    if (language === "config") return { facts: configFacts(this.path, src), names: [] };
    if (this.last) this.last.tree.edit(difference(this.last.src, src));
    const tree = parsers.get(language)!.parse(src, this.last?.tree);
    this.close();
    if (!tree) return NOTHING;
    this.last = { src, tree };
    const outline = OUTLINERS[language](tree.rootNode);
    if (!tree.rootNode.hasError) return toFacts(this.path, outline);
    // After a syntax error the outline is a guess, and a guess must not become a gold label.
    // Its names still count as rivals: they can make another file's definition ambiguous.
    return { facts: [], names: outline.names.map(({ name }) => ({ name, exported: false })) };
  }

  /** Syntax trees live outside the garbage-collected heap. */
  close(): void {
    this.last?.tree.delete();
    this.last = null;
  }
}

export function extract(path: string, src: string): FileFacts {
  const reader = new FileReader(path);
  try {
    return reader.read(src);
  } finally {
    reader.close();
  }
}

/** The one edit between the texts' common start and common end. */
function difference(before: string, after: string): TreeSitter.Edit {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  let same = 0;
  while (same < shorter - start && before.at(-1 - same) === after.at(-1 - same)) same++;
  const point = (text: string, index: number): TreeSitter.Point => {
    const head = text.slice(0, index);
    const row = head.split("\n").length - 1;
    return { row, column: index - (head.lastIndexOf("\n") + 1) };
  };
  const [oldEndIndex, newEndIndex] = [before.length - same, after.length - same];
  return {
    startIndex: start,
    oldEndIndex,
    newEndIndex,
    startPosition: point(before, start),
    oldEndPosition: point(before, oldEndIndex),
    newEndPosition: point(after, newEndIndex),
  };
}

function toFacts(path: string, outline: Outline): FileFacts {
  // Overloads, property setters and shadowed values share a name: no single right answer.
  const count = new Map<string, number>();
  for (const { name } of [...outline.functions, ...outline.values]) {
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  const single = (d: { name: string }): boolean => d.name !== "" && count.get(d.name) === 1;
  const facts: Fact[] = [];
  const behaviour = (form: Form, name: string, value: string | undefined, param?: string): void => {
    if (value === undefined || !isLiteral(value)) return;
    facts.push({ kind: "api_behaviour", form, path, name, ...(param && { param }), value });
  };
  for (const d of outline.functions.filter((f) => f.exported && single(f))) {
    if (d.params && d.params.length > 0) {
      const value = d.params.map((p) => p.name).join(", ");
      facts.push({ kind: "signature", form: "params", path, name: d.name, value });
    }
    for (const p of d.params ?? []) behaviour("default", d.name, p.value, p.name);
    const seen = d.options.map((o) => o.name);
    for (const o of d.options) {
      if (seen.filter((n) => n === o.name).length === 1)
        behaviour("option", d.name, o.value, o.name);
    }
  }
  for (const v of outline.values.filter(single)) {
    if (!RELEASE.test(v.name)) behaviour(v.form, v.name, v.value);
  }
  return { facts, names: outline.names };
}

// Release bookkeeping and dependency pins change constantly and nobody writes notes about them.
const RELEASE = /version|series|release|codename/i;
const IGNORED_CONFIG =
  /(^|\.)(version|description|name|readme|license|homepage|url|email|author|repository|documentation|bugs|packageManager|funding|[\w-]*[dD]ependencies|urls|overrides|resolutions|release[\w-]*|scripts\.[\w:-]*(release|publish|version)[\w:-]*)(\.|$)/;

export function configFacts(path: string, src: string): Fact[] {
  return configScalars(path, src)
    .filter(([key, value]) => !IGNORED_CONFIG.test(key) && value !== "" && value.length <= 80)
    .map(([name, value]) => ({ kind: "config_key", form: "key", path, name, value }));
}

function configScalars(path: string, src: string): [string, string][] {
  if (path.endsWith("go.mod")) {
    return [...src.matchAll(/^(go|toolchain)[ \t]+(\S+)[ \t]*$/gm)].map((m) => [m[1]!, m[2]!]);
  }
  if (path.endsWith(".toml")) return tomlScalars(src);
  try {
    return jsonScalars(JSON.parse(src));
  } catch {
    return []; // broken at this commit
  }
}

function jsonScalars(node: unknown, prefix = ""): [string, string][] {
  if (Array.isArray(node) || node === null) return [];
  if (typeof node !== "object") return [[prefix, String(node)]];
  // Keys containing dots (export maps) would make the dotted name ambiguous.
  return Object.entries(node as object)
    .filter(([k]) => !k.includes("."))
    .flatMap(([k, v]) => jsonScalars(v, prefix ? `${prefix}.${k}` : k));
}

/** Single-line `key = scalar` pairs under plain [tables]. Arrays and [[tables]] are skipped. */
function tomlScalars(src: string): [string, string][] {
  const out: [string, string][] = [];
  let table: string | null = "";
  for (const line of src.split("\n")) {
    const header = /^\[(\[?)([^\]]+)\]/.exec(line);
    if (header) {
      table = header[1] || header[2]!.includes('"') ? null : header[2]!.trim();
      continue;
    }
    const pair =
      /^([\w.-]+)\s*=\s*(?:"([^"\\]*)"|'([^']*)'|(true|false|-?\d[\d._]*))\s*(?:#.*)?$/.exec(line);
    if (!pair || table === null) continue;
    out.push([table ? `${table}.${pair[1]}` : pair[1]!, pair[2] ?? pair[3] ?? pair[4]!]);
  }
  return out;
}
