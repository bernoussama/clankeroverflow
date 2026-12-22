# CodeDrift

A benchmark for shared coding memory. Coding agents save notes about a codebase, other agents on
other machines read them later, and by then the code may have changed. CodeDrift measures whether
an agent can tell which notes still hold, answer correctly anyway, and say what the outdated ones
should be replaced with.

Every case comes from the real history of a popular public repo. None of them is a repo that
ClankerOverflow was tuned on.

- **How it works, what the metrics mean and what the limits are:** [PAPER.md](PAPER.md)
- **Status:** case maker, scorer and six of eight arms work. **No model has been run on it.** The two
  ClankerOverflow arms wait for PRs #75 and #76.

## At a glance

|                                                      |                                                                               |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| Cases                                                | 959: 240 each on signatures, config keys and file locations, 239 on behaviour |
| Repos                                                | 78, in Python, Go, Rust, TypeScript and JavaScript                            |
| Score from reading code perfectly and ignoring notes | 50%                                                                           |
| Score from always believing the newest note          | 58%                                                                           |
| Score from weighing the notes and the code carefully | 100%                                                                          |
| Expected cost of a 48-case pilot, all arms           | $3 on Haiku 5.5, $47 on Sonnet 5.6, $93 on Opus 5.6                           |

## Commands

Needs Node 24 and git. Run from `packages/codedrift`.

```bash
pnpm codedrift mine                   # full set -> runs/cases.json, sample -> sample/
pnpm codedrift policies --cases runs/cases.json       # what fixed rules score, no model
pnpm codedrift render --arm log-search --out runs/x   # Harbor tasks for one arm
pnpm codedrift estimate --cases runs/cases.json       # offline cost estimate
pnpm codedrift run --model claude-opus-5-6            # writes tasks, only PRINTS harbor commands
python3 -I scripts/verify/labels.py runs/cases.json   # re-checks every label with other parsers
```

The first `mine` clones about 5 GB of git history and reads it, which took over an hour on a busy four-core machine. Later runs take a few minutes: scans are cached in `~/.cache/codedrift`. The verifier also
needs Go and Cargo.

Mining is deterministic. Repo heads and the seed are pinned in `repos.json`, and
`sample/manifest.json` holds the SHA-256 of the full set, so anyone can rebuild it and compare. The
full set itself is not in git, because it contains the answers.

## Layout

| Path              | What it does                                                             |
| ----------------- | ------------------------------------------------------------------------ |
| `repos.json`      | the pinned repos, seed and window                                        |
| `src/extract.ts`  | reads facts from Python, JS/TS, Go, Rust and config files                |
| `src/scan.ts`     | replays a repo's history and records when each fact held which value     |
| `src/mine.ts`     | turns those histories into cases                                         |
| `src/phrase.ts`   | wording of questions and notes                                           |
| `src/arms.ts`     | what each memory system shows the agent                                  |
| `src/harbor.ts`   | writes Harbor tasks                                                      |
| `src/score.ts`    | the scorer, copied into each task's separate verifier                    |
| `src/policies.ts` | fixed rules that bound what an agent can score                           |
| `scripts/verify/` | independent label checks: `ast`, TypeScript compiler, `go/parser`, `syn` |
| `sample/`         | 12 cases, their Harbor tasks, and the manifest of the full set           |
