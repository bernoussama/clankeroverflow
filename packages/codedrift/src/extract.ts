import type { Fact } from "./types.ts";

/** Blank out Python strings and comments, keeping every offset and newline. */
export function maskPython(src: string): string {
  const token =
    /("""|''')(?:\\[\s\S]|(?!\1)[\s\S])*\1|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g;
  return src.replace(token, (m) => m.replace(/[^\n]/g, " "));
}

/** Index of the bracket closing the one at `open`, or -1. */
function closing(masked: string, open: number): number {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    const c = masked[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return i;
  }
  return -1;
}

/** Split [start, end) at top-level commas. */
function splitArgs(masked: string, start: number, end: number): [number, number][] {
  const parts: [number, number][] = [];
  let depth = 0;
  let from = start;
  let lambda = false; // inside `lambda a, b:`, whose commas are not ours
  for (let i = start; i < end; i++) {
    const c = masked[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth > 0) continue;
    else if (/^\blambda\b/.test(masked.slice(i, i + 7)) && !/\w/.test(masked[i - 1] ?? "")) {
      lambda = true;
    } else if (c === ":") lambda = false;
    else if (c === "," && !lambda) {
      parts.push([from, i]);
      from = i + 1;
    }
  }
  parts.push([from, end]);
  return parts;
}

/**
 * Only plain literals count as behaviour. `256 * 1024` -> `DEFAULT_CHUNK_SIZE` may be the same
 * number, and `5` -> `None` may still mean 5 inside the function, so neither proves a change.
 */
const LITERAL = /^(?:True|False|-?\d+(?:\.\d+)?|"[^"\\]*"|'[^'\\]*')$/;

export interface Param {
  name: string;
  default: string | null;
}

export interface PyDef {
  name: string;
  type: "class" | "function";
  topLevel: boolean;
  params: Param[];
}

function parseParam(src: string, masked: string, start: number, end: number): Param | null {
  const text = masked.slice(start, end);
  const name = /^\s*\*{0,2}\s*([A-Za-z_]\w*)/.exec(text)?.[1];
  if (!name) return null; // bare `*`, `/`, or a trailing comma
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "=" && depth === 0) {
      return { name, default: src.slice(start + i + 1, end).trim() };
    }
  }
  return { name, default: null };
}

/** Classes, functions and methods, with qualified names. Skips defs nested in functions. */
export function parsePython(src: string): PyDef[] {
  const masked = maskPython(src);
  // Matches every non-blank line, so that any dedent closes the scopes it leaves.
  const head = /^([ \t]*)(?:(?:async[ \t]+)?(def|class)[ \t]+(\w+)|\S)/gm;
  const stack: { indent: number; name: string; isClass: boolean }[] = [];
  const defs: PyDef[] = [];
  for (let m = head.exec(masked); m; m = head.exec(masked)) {
    const indent = m[1]!.length;
    while (stack.length > 0 && stack.at(-1)!.indent >= indent) stack.pop();
    if (!m[3]) continue;
    const name = m[3];
    const isClass = m[2] === "class";
    // Jump past the bracketed header: its closing line must not look like a dedent.
    const open = head.lastIndex + /^\s*/.exec(masked.slice(head.lastIndex))![0].length;
    const close = masked[open] === "(" ? closing(masked, open) : -1;
    if (close > 0) head.lastIndex = close;
    const nested = stack.some((s) => !s.isClass);
    const qualified = [...stack.map((s) => s.name), name].join(".");
    const isMethod = stack.length > 0;
    stack.push({ indent, name, isClass });
    // The outermost scope is indented: it sits in an `if`/`try`, so its presence is conditional.
    const conditional = stack[0]!.indent > 0;
    if (nested || conditional) continue;
    let params: Param[] = [];
    if (!isClass) {
      if (close < 0) continue; // e.g. PEP 695 `def f[T](...)`
      params = splitArgs(masked, open + 1, close)
        .map(([a, b]) => parseParam(src, masked, a, b))
        .filter((p) => p !== null);
      if (isMethod && ["self", "cls"].includes(params[0]?.name ?? "")) params.shift();
    }
    defs.push({
      name: qualified,
      type: isClass ? "class" : "function",
      topLevel: !isMethod,
      params,
    });
  }
  return defs;
}

const isPublic = (name: string): boolean =>
  name.split(".").every((p) => !p.startsWith("_") || p === "__init__");

/** Facts readable from one Python file. File locations need the whole tree: see `locate`. */
export function pythonFacts(path: string, src: string): Fact[] {
  const defs = parsePython(src);
  const count = new Map<string, number>();
  for (const d of defs) count.set(d.name, (count.get(d.name) ?? 0) + 1);
  const facts: Fact[] = [];
  for (const d of defs) {
    // Overloads and property setters define a name twice: no single right answer.
    if (d.type !== "function" || count.get(d.name) !== 1 || !isPublic(d.name)) continue;
    const key = `${path}::${d.name}`;
    if (d.params.length > 0) {
      const value = d.params.map((p) => p.name).join(", ");
      facts.push({ kind: "signature", key, subject: d.name, value, path });
    }
    for (const p of d.params) {
      if (p.default === null || p.default.length > 40 || p.name.startsWith("_")) continue;
      if (!LITERAL.test(p.default)) continue;
      facts.push({
        kind: "api_behaviour",
        key: `${key}::${p.name}`,
        subject: `${d.name}::${p.name}`,
        value: p.default,
        path,
      });
    }
  }
  // Module constants such as Scrapy's default settings: behaviour a user gets without asking.
  const constants = [...maskPython(src).matchAll(/^([A-Z][A-Z0-9_]+)(?:[ \t]*:[^=\n]+)?[ \t]*=/gm)];
  for (const m of constants) {
    const name = m[1]!;
    if (/VERSION|SERIES/.test(name)) continue; // release bookkeeping, as in IGNORED_CONFIG
    if (constants.filter((o) => o[1] === name).length > 1) continue;
    const line = src.slice(m.index + m[0].length).split("\n", 1)[0]!;
    const value = line.replace(/\s+#.*$/, "").trim();
    if (value.length > 40 || !LITERAL.test(value)) continue;
    facts.push({ kind: "api_behaviour", key: `${path}::${name}`, subject: name, value, path });
  }
  return facts;
}

/** Public top-level classes and functions defined in exactly one file. */
export function locate(files: Iterable<[path: string, defs: string[]]>): Fact[] {
  const where = new Map<string, string[]>();
  for (const [path, defs] of files) {
    for (const name of defs) where.set(name, [...(where.get(name) ?? []), path]);
  }
  return [...where]
    .filter(([, paths]) => paths.length === 1)
    .map(([name, paths]) => ({
      kind: "file_location" as const,
      key: name,
      subject: name,
      value: paths[0]!,
      path: paths[0]!,
    }));
}

export const topLevelNames = (src: string): string[] =>
  parsePython(src)
    .filter((d) => d.topLevel && isPublic(d.name))
    .map((d) => d.name);

// Release bookkeeping and dependency pins change constantly and nobody writes notes about them.
const IGNORED_CONFIG =
  /(^|\.)(version|description|name|readme|license|homepage|url|email|\w*[dD]ependencies|urls|scripts\.\w*release\w*)(\.|$)/;

export function configFacts(path: string, src: string): Fact[] {
  const entries = path.endsWith(".json") ? jsonScalars(JSON.parse(src)) : tomlScalars(src);
  return entries
    .filter(([key, value]) => !IGNORED_CONFIG.test(key) && value !== "" && value.length <= 80)
    .map(([key, value]) => ({
      kind: "config_key" as const,
      key: `${path}::${key}`,
      subject: key,
      value,
      path,
    }));
}

function jsonScalars(node: unknown, prefix = ""): [string, string][] {
  if (Array.isArray(node)) return [];
  if (typeof node === "object" && node !== null) {
    return Object.entries(node).flatMap(([k, v]) => jsonScalars(v, prefix ? `${prefix}.${k}` : k));
  }
  return node === null ? [] : [[prefix, String(node)]];
}

/** Single-line `key = scalar` pairs under plain [tables]. Arrays and [[tables]] are skipped. */
function tomlScalars(src: string): [string, string][] {
  const out: [string, string][] = [];
  let table: string | null = "";
  for (const line of src.split("\n")) {
    const header = /^\[(\[?)([^\]]+)\]/.exec(line);
    if (header) {
      table = header[1] ? null : header[2]!.trim();
      continue;
    }
    const pair =
      /^([\w.-]+)\s*=\s*(?:"([^"\\]*)"|'([^']*)'|(true|false|-?\d[\d._]*))\s*(?:#.*)?$/.exec(line);
    if (!pair || table === null) continue;
    out.push([table ? `${table}.${pair[1]}` : pair[1]!, pair[2] ?? pair[3] ?? pair[4]!]);
  }
  return out;
}
