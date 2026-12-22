"""Check every note and gold answer against git with Python's own parsers.

Shares no code with the case maker, so an extractor bug shows up here as a mismatch.
Usage: python3 -I scripts/verify_labels.py [cases.json]   (needs the clones `mine` caches)
"""

import ast
import json
import subprocess
import sys
import tomllib
import warnings
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path.home() / ".cache/codedrift"
SOURCES = {r["name"]: r["source"] for r in json.loads((ROOT / "repos.json").read_text())["repos"]}
DEFS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
warnings.simplefilter("ignore")  # old code has invalid escape sequences


@lru_cache(None)
def git(repo, *args):
    git_dir = CACHE / f"{repo.replace('/', '__')}.git"
    out = subprocess.run(["git", "--git-dir", git_dir, *args], capture_output=True)
    return out.stdout.decode()


def tree(repo, commit, path):
    return ast.parse(git(repo, "show", f"{commit}:{path}"))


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


def definition(module, qualified):
    body = module.body
    for name in qualified.split("."):
        [node] = [n for n in body if isinstance(n, DEFS) and n.name == name]
        body = node.body
    return node


def actual(repo, commit, kind, key):
    if kind == "file_location":
        hits = git(repo, "grep", "-lE", rf"^(async def|def|class) {key}\b", commit, "--", *SOURCES[repo])
        paths = [line.split(":", 1)[1] for line in hits.split() if line.endswith(".py")]
        [path] = [p for p in paths if any(getattr(n, "name", 0) == key for n in tree(repo, commit, p).body)]
        return path

    path, _, rest = key.partition("::")
    if kind == "config_key":
        text = git(repo, "show", f"{commit}:{path}")
        value = lookup(json.loads(text) if path.endswith(".json") else tomllib.loads(text), rest)
        return str(value).lower() if isinstance(value, bool) else str(value)

    module = tree(repo, commit, path)
    name, _, param = rest.partition("::")
    if kind == "api_behaviour" and not param:
        [value] = [
            n.value
            for n in module.body
            if (isinstance(n, ast.Assign) and any(getattr(t, "id", 0) == name for t in n.targets))
            or (isinstance(n, ast.AnnAssign) and getattr(n.target, "id", 0) == name)
        ]
        return ast.literal_eval(value)

    args = definition(module, name).args
    positional = args.posonlyargs + args.args
    if kind == "api_behaviour":
        defaults = dict(zip([a.arg for a in positional][::-1], args.defaults[::-1]))
        defaults |= {a.arg: d for a, d in zip(args.kwonlyargs, args.kw_defaults) if d}
        return ast.literal_eval(defaults[param])
    ordered = [*positional, args.vararg, *args.kwonlyargs, args.kwarg]
    names = [a.arg for a in ordered if a]
    if "." in name and names[0] in ("self", "cls"):
        names = names[1:]
    return ", ".join(names)


def claims(case):
    """(label, commit, topic, value) for everything the case asserts."""
    topic = case["notes"][0]["topic"]
    old = case["answer"] if case["staleAnswer"] is None else case["staleAnswer"]
    yield "true at A", case["noteCommit"], topic, old
    yield "gold at B", case["questionCommit"], topic, case["answer"]
    if case["staleAnswer"] is not None:
        parent = git(case["repo"], "rev-parse", f"{case['questionCommit']}^1").strip()
        yield "old until B", parent, topic, old
    for note in case["distractors"]:
        if note["topic"].startswith("signature|"):
            value = note["text"].split("takes these parameters: ")[1][:-1]
        else:
            value = note["text"].split("`")[-2]
        yield "distractor at B", case["questionCommit"], note["topic"], value


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else ROOT / "sample/cases.json"
    checked = wrong = 0
    for case in json.loads(Path(path).read_text()):
        for label, commit, topic, claimed in claims(case):
            kind, key = topic.split("|", 1)
            if kind == "api_behaviour":
                claimed = ast.literal_eval(claimed)
            try:
                found = actual(case["repo"], commit, kind, key)
            except Exception as error:
                found = error
            checked += 1
            if found != claimed or type(found) is not type(claimed):
                wrong += 1
                print(f"{case['id']} {label}: {topic}\n  claimed {claimed!r}\n  found   {found!r}")
    print(f"{checked} claims checked, {wrong} wrong")
    sys.exit(wrong > 0)


main()
