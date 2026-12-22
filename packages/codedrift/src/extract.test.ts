import { describe, expect, it } from "vitest";
import { extract, FileReader, languageOf } from "./extract.ts";

const facts = (path: string, src: string): Record<string, string> =>
  Object.fromEntries(
    extract(path, src).facts.map((f) => [
      `${f.form} ${f.name}${f.param ? `(${f.param})` : ""}`,
      f.value,
    ]),
  );
const exported = (path: string, src: string): string[] =>
  extract(path, src).names.flatMap((n) => (n.exported ? [n.name] : []));

describe("python", () => {
  const src = `
class Client:
    """def not_real(a, b): ..."""
    retries: int = 3
    def get(self, url: str, *, sep="a,b)", timeout: float = 5.0, pick=lambda r, b: "x", **extra): ...
    @property
    def base(self, a=1): ...
    @base.setter
    def base(self, b=2): ...
    def _hidden(self, a): ...

if True:
    def guarded(q=1): ...

def top(a, /, b=None): ...

VERSION = "1"
DELAY: int = 0  # seconds
TWICE = 1
TWICE = 2
SIZE = 2 * KB
DEFAULTS = {"limit": 10, "nested": {"mode": "fast"}}
`;

  it("reads signatures, literal defaults and constants", () => {
    expect(facts("m.py", src)).toEqual({
      "params Client.get": "url, sep, timeout, pick, extra",
      "params top": "a, b",
      "default Client.get(sep)": '"a,b)"',
      "default Client.get(timeout)": "5.0",
      "field Client.retries": "3",
      "constant DELAY": "0",
      "entry DEFAULTS.limit": "10",
      "entry DEFAULTS.nested.mode": '"fast"',
    });
    expect(exported("m.py", src)).toEqual(["Client", "top"]);
  });
});

describe("typescript and javascript", () => {
  it("reads options, classes and constant objects, and skips overloads", () => {
    const src = `
export function fetch(this: X, url: string, { retries = 2, mode: m = "a" }: Options = {}) {}
export function over(a: string): void;
export function over(a: any) {}
export const send = async (a, ...rest) => {};
export class Pool {
  size = 8;
  constructor(private max = 5) {}
  private hidden(a) {}
}
const defaults = { timeout: 0, nested: { "keep-alive": true } } as const;
function internal(a) {}
`;
    expect(facts("m.ts", src)).toEqual({
      "option fetch(retries)": "2",
      "option fetch(mode)": '"a"',
      "params send": "a, rest",
      "field Pool.size": "8",
      "params Pool.constructor": "max",
      "default Pool.constructor(max)": "5",
      "entry defaults.timeout": "0",
      "entry defaults.nested.keep-alive": "true",
    });
  });

  it("follows separate export lists", () => {
    const src = "function a(x) {}\nfunction b(y) {}\nclass C {}\n";
    expect(exported("m.js", `${src}module.exports = { a, C };`)).toEqual(["a", "C"]);
    expect(exported("m.mjs", `${src}export { b as z };`)).toEqual(["b"]);
  });
});

it("reads Go", () => {
  const src = `package a
const Limit = 1 << 20
var Default = Config{Timeout: 5 * time.Second, Retry: Retry{Max: 3}, Hook: hook}
func NewConfig() *Config { return &Config{Size: 10} }
func (c *Client[T]) Do(ctx context.Context, a, b int) error { return nil }
func (c *Client[T]) Skip(string) {}
func hidden(a int) {}
`;
  expect(facts("a.go", src)).toEqual({
    "constant Limit": "1 << 20",
    "entry Default.Timeout": "5 * time.Second",
    "entry Default.Retry.Max": "3",
    "entry NewConfig().Size": "10",
    "params Client.Do": "ctx, a, b",
  });
});

it("reads Rust", () => {
  const src = `
pub const LIMIT: usize = 8 * 1024;
#[cfg(windows)]
pub const SEP: u8 = 1;
impl Default for Config { fn default() -> Self { Self { size: 10, name: name() } } }
impl Pool {
    pub fn new(mut max: usize, self_: u8) -> Self { Pool { wait: Duration::from_secs(5), max } }
    pub fn take(&mut self, (a, b): (u8, u8)) {}
    fn hidden(&self, a: u8) {}
}
`;
  expect(facts("a.rs", src)).toEqual({
    "constant LIMIT": "8 * 1024",
    "entry Config::default().size": "10",
    "entry Pool::new().wait": "Duration::from_secs(5)",
    "params Pool::new": "max, self_",
  });
});

it("trusts nothing in a file with syntax errors, but still counts its names as rivals", () => {
  const { facts, names } = extract("m.py", "def ok(a=1): ...\ndef broken(:\n");
  expect(facts).toEqual([]);
  expect(names).toContainEqual({ name: "ok", exported: false });
  expect(names.some((n) => n.exported)).toBe(false);
});

it("reads an edited file the same way as a fresh one", () => {
  const versions = [
    "def a(x=1): ...\n",
    "# note\ndef a(x=1, y=2): ...\n",
    "def a(:",
    "",
    "def é(ü=1): ...\nclass B:\n    z = 4\n",
    "class B:\n    z = 45\n    def a(self, x): ...\n",
  ];
  const reader = new FileReader("m.py");
  for (const src of versions) expect(reader.read(src)).toEqual(extract("m.py", src));
  reader.close();
});

it("skips tests, examples, vendored and generated code", () => {
  const paths = ["src/a.ts", "tests/a.py", "a_test.go", "a.d.ts", "vendor/a.go", "a.test.ts"];
  expect(paths.filter((p) => languageOf(p) !== null)).toEqual(["src/a.ts"]);
});

describe("config", () => {
  it("reads TOML scalars by table", () => {
    const toml = `[project]\nversion = "1"\nrequires-python = ">=3.9"  # why\ndeps = ["a"]\n[tool.x]\nstrict = true\n[[tool.y]]\nz = 1\n`;
    expect(facts("pyproject.toml", toml)).toEqual({
      "key project.requires-python": ">=3.9",
      "key tool.x.strict": "true",
    });
  });

  it("reads package.json scalars, skipping versions and dependencies", () => {
    const pkg = `{"version":"1","type":"module","devDependencies":{"a":"1"},"scripts":{"test":"tap"}}`;
    expect(facts("package.json", pkg)).toEqual({ "key type": "module", "key scripts.test": "tap" });
  });

  it("reads the Go version from go.mod", () => {
    expect(facts("go.mod", "module x\n\ngo 1.22\n\nrequire y v1.0.0\n")).toEqual({
      "key go": "1.22",
    });
  });
});
