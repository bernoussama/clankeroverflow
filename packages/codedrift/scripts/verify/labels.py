"""Check every note and gold answer against git with each language's own parser.

Shares no parsing code with the case maker, so an extractor bug shows up here as a mismatch.
Usage: python3 -I scripts/verify/labels.py [cases.json]
Needs the clones `mine` caches, plus node, go and cargo for the languages in the set.

Helpers read one JSON query per line, {file, form, name, param}, and print one JSON answer per
line: a list of names for `params`, a boolean for `location`, source text otherwise, null when
the name is missing or ambiguous, {"unparsed": true} when this parser rejects the file.
"""

import ast
import json
import re
import subprocess
import sys
import tempfile
import tomllib
import warnings
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CACHE = Path.home() / ".cache/codedrift"
HELPERS = {
    "ts": ["node", HERE / "typescript.mjs"],
    "go": ["go", "run", HERE / "golang.go"],
    "rs": ["cargo", "run", "-q", "--release", "--manifest-path", HERE / "rust/Cargo.toml"],
}
JS = ("ts", "mts", "tsx", "js", "mjs", "cjs", "jsx")
# Which files count as the library is the benchmark's rule, not something to re-derive.
SKIPPED = re.compile(re.search(r"const SKIPPED =\s*/(.*)/;", (ROOT / "src/extract.ts").read_text())[1])
warnings.simplefilter("ignore")  # old code has invalid escape sequences


def git(repo, *args, stdin=None):
    command = ["git", "--git-dir", CACHE / f"{repo.replace('/', '__')}.git", *args]
    return subprocess.run(command, input=stdin, capture_output=True).stdout


def language(path):
    ext = path.rsplit(".", 1)[-1]
    return "config" if ext in ("json", "toml", "mod") else "ts" if ext in JS else ext


@lru_cache(4096)
def python_file(file):
    tree = ast.parse(Path(file).read_bytes())
    return tree, Path(file).read_text()


def python(file, form, name, param):
    tree, text = python_file(file)
    definitions = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
    if form == "entry":
        return python_entry(tree, text, name)
    *scope, last = name.split(".")
    body = tree.body
    for outer in scope:
        [node] = [n for n in body if isinstance(n, ast.ClassDef) and n.name == outer]
        body = node.body

    def assigned(n):
        targets = n.targets if isinstance(n, ast.Assign) else [n.target] if isinstance(n, ast.AnnAssign) else []
        return any(getattr(t, "id", None) == last for t in targets)

    if form == "location":
        return any(isinstance(n, definitions) and n.name == last for n in body)
    if form in ("constant", "field"):
        [value] = [n.value for n in body if assigned(n)]
        return ast.get_source_segment(text, value)
    [node] = [n for n in body if isinstance(n, definitions) and n.name == last]
    args = node.args
    positional = args.posonlyargs + args.args
    if form == "default":
        defaults = dict(zip([a.arg for a in positional][::-1], args.defaults[::-1]))
        defaults |= {a.arg: d for a, d in zip(args.kwonlyargs, args.kw_defaults) if d}
        return ast.get_source_segment(text, defaults[param])
    names = [a.arg for a in (*positional, args.vararg, *args.kwonlyargs, args.kwarg) if a]
    return names[1:] if scope and names[0] in ("self", "cls") else names


def python_entry(tree, text, name):
    """`DEFAULTS.a.b`, or `Class.DEFAULTS.a`: walk down classes, then dict literals."""
    parts, node = name.split("."), tree
    while parts:
        key = parts.pop(0)
        if isinstance(node, ast.Dict):
            hits = [v for k, v in zip(node.keys, node.values) if key == (k.id if isinstance(k, ast.Name) else str(getattr(k, "value", None)))]
        else:
            classes = [n for n in node.body if isinstance(n, ast.ClassDef) and n.name == key]
            assigns = [n for n in node.body if isinstance(n, (ast.Assign, ast.AnnAssign)) and n.value]
            targets = [(n, t) for n in assigns for t in getattr(n, "targets", None) or [n.target]]
            hits = classes or [n.value for n, t in targets if getattr(t, "id", None) == key]
        [node] = hits
    return ast.get_source_segment(text, node)


def bare(value):
    """Notes quote the code as it was; a later reformatting is no change of value."""
    if not isinstance(value, str):
        return value
    if quoted := re.fullmatch(r"""(["'`])(.*)\1""", value):
        return quoted[2]
    if re.fullmatch(r"\d+(\s*(\*|<<)\s*\d{1,6})+", value):  # 32 << 20 is 32 * 1024 * 1024
        first, *rest = re.findall(r"\d+|\*|<<", value)
        total = int(first)
        for op, n in zip(rest[::2], rest[1::2]):
            total = total * int(n) if op == "*" else total << int(n)
        return float(total) if total < 2**53 else str(total)
    try:
        return float(value)
    except ValueError:
        return re.sub(r"\s", "", value)


def lookup(data, dotted):
    """Resolve a dotted key whose parts may themselves contain dots."""
    if dotted == "":
        return data
    parts = dotted.split(".")
    for i in range(len(parts), 0, -1):
        key = ".".join(parts[:i])
        if isinstance(data, dict) and key in data:
            return lookup(data[key], ".".join(parts[i:]))
    raise KeyError(dotted)


def config(file, path, name):
    text = Path(file).read_text()
    if path.endswith("go.mod"):
        [value] = [line.split()[1] for line in text.splitlines() if line.split()[:1] == [name]]
        return value
    value = lookup(json.loads(text) if path.endswith(".json") else tomllib.loads(text), name)
    return str(value).lower() if isinstance(value, bool) else str(value)


def claims(case):
    """(label, commit, topic, value, whether to look for rival definitions)."""
    topic = case["notes"][0]["topic"]
    for note in case["notes"]:
        yield "note", note["commit"], topic, note["value"], True
    yield "answer", case["askedCommit"], topic, case["answer"], True
    yield "now", case["questionCommit"], topic, case["current"], True
    if case["changeCommit"]:
        parent = git(case["repo"], "rev-parse", f"{case['changeCommit']}^1").decode().strip()
        yield "before the change", parent, topic, case["notes"][0]["value"], True
        after = case["wrongVersion"] if case["mode"] == "past" or case["scenario"] == "reverted" else case["answer"]
        yield "after the change", case["changeCommit"], topic, after, True
    for note in case["distractors"]:
        yield "distractor when written", note["commit"], note["topic"], note["value"], False
        yield "distractor now", case["questionCommit"], note["topic"], note["value"], False


def static_problems(case):
    """Labels that follow from the values alone."""
    for note in case["notes"]:
        if (note["id"] in case["staleNoteIds"]) != (note["value"] != case["current"]):
            yield f"stale label of {note['id']}"
    for note in case["notes"] + case["distractors"]:
        if note["value"] not in note["text"]:
            yield f"text of {note['id']} does not state its value"
    if case["answer"] == case["wrongVersion"]:
        yield "nothing changed"


def fetch(job):
    """Write every needed (commit, path) of one repo to disk through one git process."""
    repo, wanted, folder = job
    names = sorted(wanted)
    out = git(repo, "cat-file", "--batch", stdin="".join(f"{c}:{p}\n" for c, p in names).encode())
    files, at = {}, 0
    for commit, path in names:
        eol = out.index(b"\n", at)
        head = out[at:eol].decode()
        at = eol + 1
        if head.endswith(" missing"):
            continue
        blob, _, size = head.split(" ")
        file = folder / f"{blob}.{path.rsplit('.', 1)[-1]}"
        if not file.exists():
            file.write_bytes(out[at : at + int(size)])
        at += int(size) + 1
        files[repo, commit, path] = str(file)
    return files


def rivals(claim):
    """Other library files that mention the name and could define it too."""
    repo, commit, name, path = claim
    out = git(repo, "grep", "-lwF", name, commit).decode().splitlines()
    paths = [line.split(":", 1)[1] for line in out]
    return [p for p in paths if p != path and language(p) in ("py", "ts", "go", "rs") and not SKIPPED.search(p)]


def main():
    cases = json.loads(Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "sample/cases.json").read_text())
    problems = [f"{c['id']}: {p}" for c in cases for p in static_problems(c)]
    # (case id, label, repo, commit, path, form, name, param, expected)
    checks, unique = [], []
    for case in cases:
        for label, commit, topic, value, search in claims(case):
            form, path, name, param = topic.split("|")
            if form == "location":
                checks.append((case["id"], label, case["repo"], commit, value, form, name, param, True))
                if search:
                    unique.append((case["id"], label, case["repo"], commit, name, value))
            else:
                checks.append((case["id"], label, case["repo"], commit, path, form, name, param, value))

    with ThreadPoolExecutor(4) as pool, tempfile.TemporaryDirectory() as folder:
        searches = list({u[2:]: None for u in unique})
        rival_paths = dict(zip(searches, pool.map(rivals, searches)))
        for id, label, repo, commit, name, path in unique:
            paths = rival_paths[repo, commit, name, path]
            checks += [(id, f"{label}, rival", repo, commit, p, "location", name, "", False) for p in paths]
        wanted = defaultdict(set)
        for _, _, repo, commit, path, *_ in checks:
            wanted[repo].add((commit, path))
        files = {}
        for found in pool.map(fetch, [(r, w, Path(folder)) for r, w in wanted.items()]):
            files |= found

        by_language = defaultdict(list)
        for check in checks:
            by_language[language(check[4])].append(check)
        found = {}
        for lang, group in by_language.items():
            group.sort(key=lambda c: files.get(c[2:5], ""))
            queries = [
                {"file": files.get(c[2:5], ""), "form": c[5], "name": c[6], "param": c[7]} for c in group
            ]
            if lang in HELPERS:
                lines = "".join(json.dumps(q) + "\n" for q in queries)
                run = subprocess.run(HELPERS[lang], input=lines, capture_output=True, text=True)
                if run.returncode:
                    sys.exit(run.stderr)
                answers = [json.loads(line) for line in run.stdout.splitlines()]
            else:
                answers = []
                for check, q in zip(group, queries):
                    try:
                        answers.append(config(q["file"], check[4], q["name"]) if lang == "config" else python(**q))
                    except SyntaxError:  # Python 2
                        answers.append({"unparsed": True})
                    except Exception as error:
                        answers.append(repr(error))
            assert len(answers) == len(group)
            found[lang] = list(zip(group, answers))

    counts, unread = Counter(), 0
    for lang, group in found.items():
        for (id, label, _, commit, path, form, name, param, expected), actual in group:
            counts[lang] += 1
            if form == "params" and isinstance(actual, list):
                actual = ", ".join(actual)
            if actual == {"unparsed": True}:
                unread += 1
            elif bare(actual) != bare(expected):
                problems.append(f"{id} {label}: {form} {path} {name} {param} @ {commit[:10]}\n  expected {expected!r}\n  found    {actual!r}")
    print("\n".join(problems))
    print(f"{sum(counts.values())} claims checked {dict(counts)}, {len(problems)} wrong, {unread} in files this parser rejects")
    sys.exit(len(problems) > 0)


main()
