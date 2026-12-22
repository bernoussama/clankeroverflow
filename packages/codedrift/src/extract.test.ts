import { describe, expect, it } from "vitest";
import { configFacts, locate, parsePython, pythonFacts, topLevelNames } from "./extract.ts";

const PY = `
class Client:
    """Example:

def not_real(a, b): ...
    """

    def get(
        self,
        url: str,
        *,
        params: Dict[str, int] = {"a": 1, "b": 2},  # not, a, param
        sep: str = "a,b)",
        timeout: float = 5.0,
        pick=lambda r, b: "utf-8",
        **extra: Any,
    ) -> None:
        def inner(x=1): ...

    async def close(self): ...

    @property
    def base(self, a=1): ...
    @base.setter
    def base(self, b=2): ...

if True:
    def guarded(q=1): ...
    class Guarded:
        def method(self, q=1): ...

def top(a, /, b=None): ...

VERSION = "1"
DELAY: int = 0  # seconds
AGENT = "x/1 # y"
TWICE = 1
TWICE = 2
SIZE = 2 * KB
`;

const values = (kind: string): Record<string, string> =>
  Object.fromEntries(
    pythonFacts("m.py", PY)
      .filter((f) => f.kind === kind)
      .map((f) => [f.subject, f.value]),
  );

describe("python facts", () => {
  it("finds real definitions only, with qualified names", () => {
    expect(parsePython(PY).map((d) => d.name)).toEqual([
      "Client",
      "Client.get",
      "Client.close",
      "Client.base",
      "Client.base",
      "top",
    ]);
    expect(topLevelNames(PY)).toEqual(["Client", "top"]);
  });

  it("reads parameters past nested brackets, strings and comments", () => {
    expect(values("signature")).toEqual({
      "Client.get": "url, params, sep, timeout, pick, extra",
      top: "a, b",
    });
  });

  it("keeps only literal defaults as behaviour", () => {
    expect(values("api_behaviour")).toEqual({
      "Client.get::sep": '"a,b)"',
      "Client.get::timeout": "5.0",
      DELAY: "0",
    });
  });
});

it("locates only names defined in one file", () => {
  const facts = locate([
    ["a.py", ["X", "Y"]],
    ["b.py", ["Y"]],
  ]);
  expect(facts.map((f) => [f.subject, f.value])).toEqual([["X", "a.py"]]);
});

describe("config facts", () => {
  const read = (path: string, src: string) =>
    configFacts(path, src).map((f) => [f.subject, f.value]);

  it("reads TOML scalars by table", () => {
    const toml = `[project]\nversion = "1"\nrequires-python = ">=3.9"  # why\ndeps = ["a"]\n[tool.x]\nstrict = true\n[[tool.y]]\nz = 1\n`;
    expect(read("pyproject.toml", toml)).toEqual([
      ["project.requires-python", ">=3.9"],
      ["tool.x.strict", "true"],
    ]);
  });

  it("reads package.json scalars, skipping versions and dependencies", () => {
    const pkg = `{"version":"1","type":"module","devDependencies":{"a":"1"},"scripts":{"test":"tap"}}`;
    expect(read("package.json", pkg)).toEqual([
      ["type", "module"],
      ["scripts.test", "tap"],
    ]);
  });
});
