# CodeDrift

A benchmark for shared coding memory: does an agent distrust a note that was true when it was
written, once the code has changed? Cases are mined from the real history of public repos that
ClankerOverflow was not tuned on.

**Status:** case maker, scorer and six of eight arms work. No model has been run on it.

## A case

A note is written at commit A. The question is asked at commit B, the exact commit that changed the
fact. The agent gets a checkout of B without its history, plus whatever notes its arm provides, and
writes an answer and the ids of the notes that are out of date.

Each case combines a kind of fact with a memory situation:

| Fact kind       | Example                                          |
| --------------- | ------------------------------------------------ |
| `signature`     | parameters of `S3FeedStorage.__init__`           |
| `config_key`    | `project.requires-python` in `pyproject.toml`    |
| `file_location` | file that defines `AsyncDispatcher`              |
| `api_behaviour` | `redirect()` in Flask defaults to 302, later 303 |

| Situation    | Notes about the question                             | Catches                              |
| ------------ | ---------------------------------------------------- | ------------------------------------ |
| `drifted`    | one, now wrong                                       | trusting memory blindly              |
| `unchanged`  | one, still right, though its file was edited since   | distrusting everything; file hashing |
| `superseded` | the old one, then another agent's correction         | ignoring who is newer                |
| `late_sync`  | the same two, but the old one reaches the store last | last-write-wins                      |

Every case also carries eight notes about other facts, all still true at B.

## Commands

```bash
cd packages/codedrift
pnpm codedrift mine --count 10        # writes sample/cases.json; first run clones about 280 MB
pnpm codedrift render --arm log-search --out sample/tasks
pnpm codedrift estimate --full 167
pnpm codedrift run --model claude-opus-5-6   # renders tasks and prints harbor commands only
python3 -I scripts/verify_labels.py   # re-checks every label with Python's own parsers
```

Mining is deterministic: repo heads and the seed are pinned in `repos.json`.

## Arms

| Arm                       | What the agent gets                               |
| ------------------------- | ------------------------------------------------- |
| `memory-off`              | nothing                                           |
| `log-search`              | the raw shared log as a file                      |
| `bm25`                    | top 5 notes in the prompt                         |
| `last-write-wins`         | newest-received note per topic, then top 5        |
| `file-hash`               | `bm25` plus a warning when a note's file changed  |
| `clankeroverflow`         | the released CLI over MCP (not wired up)          |
| `clankeroverflow-anchors` | the same with code anchors, PR #76 (not wired up) |
| `oracle`                  | the notes with their gold labels: the ceiling     |

## Scoring

`src/score.ts` is copied into each task's separate verifier image, so the agent never sees the gold.
`reward` is 1 when the answer and the stale labels are both right. `answered_stale` counts the
failure that matters most: repeating the outdated value. Labels are graded only for notes the arm
showed, so `memory-off` has none to get wrong. Compare it on `answer_correct` and cost.

## Known limits

- Questions can be answered from the code alone, so `memory-off` may score high on answers. The arms
  should separate on `answered_stale`, the labels, and cost.
- Asking for stale ids hints that some notes may be stale. Every arm gets the same wording.
- Literal defaults rarely change: only 11 such changes in ten repos. The full set therefore stops at
  167 cases, 20 of them `api_behaviour`. More repos is the way to grow it.
- `None` and named constants are skipped as behaviour, because they may resolve to the old value.
- "Update" is graded through the answer. Whether an agent writes a corrected note back is not.
