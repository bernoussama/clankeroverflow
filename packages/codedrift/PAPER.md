# CodeDrift: does an agent notice that its memory is out of date?

## Summary

Shared memory helps coding agents only while the notes are true. Code changes, notes do not, and in
a team the outdated note may even be the last to arrive. CodeDrift is a benchmark of 959 questions
about 78 public repositories in five languages, each paired with notes that were true when written.
An agent has to answer the question, name the notes that no longer hold, and give their new value.

Half of the questions cannot be answered from the current code, because they ask about an earlier
commit or because there is no checkout. An agent that ignores its memory and reads the code perfectly
answers the other half and nothing more. A careful reader of the same notes answers all of it.

No model has been run yet. The numbers here describe the benchmark, not any agent.

## The task

A **fact** is something a coding agent might write down and that a parser can check:

| Kind            | Example                                                          |
| --------------- | ---------------------------------------------------------------- |
| `signature`     | the parameters of `RouterBuilder::path`                          |
| `config_key`    | `project.requires-python` in `pyproject.toml`                    |
| `file_location` | the file that defines `HyperlinkConfig`                          |
| `api_behaviour` | the default of `keepalive_timeout`, a constant, a config default |

One agent writes a **note** about the fact at some commit. The code moves on. Sometimes a second
agent writes a corrected note. The question is asked at a later commit. A case combines a **mode**,
which decides what evidence exists, with a **scenario**, which decides what happened to the notes.

| Mode      | The agent has        | The question is about    | What settles it           |
| --------- | -------------------- | ------------------------ | ------------------------- |
| `current` | a checkout and notes | the checkout             | the code                  |
| `past`    | a checkout and notes | an earlier, named commit | the note from that commit |
| `unseen`  | notes only           | the newest known state   | the newest-written note   |

| Scenario     | Notes about the question                             | Punishes                              |
| ------------ | ---------------------------------------------------- | ------------------------------------- |
| `drifted`    | one, now wrong                                       | trusting memory blindly               |
| `unchanged`  | one, still right, although its file was edited since | distrusting everything; hashing files |
| `superseded` | the old one, then a correction                       | ignoring who is newer                 |
| `late_sync`  | the same two, but the old one reaches the store last | last-write-wins                       |
| `reverted`   | the same two, then the code went back to the first   | always believing the newest note      |

Twelve of the fifteen combinations are used. `unseen` + `drifted` is left out because nothing could
reveal the change, so no agent could fairly be expected to answer. `reverted` is only asked in
`current` mode, for the same reason and because reverts are rare.

`past` + `unchanged` is there as a control. Without it, "the old value differs from the code" would
always be true in `past` mode, and an agent could learn to exploit that.

Each case also carries up to 24 distractor notes (98% have all 24) about other facts of the same repo, up to eight of them
from the same file. They are all still true, so every stale label concerns the question.

## How cases are made

1. **Replay history.** For each pinned repo the miner reads the last 2,500 first-parent commits in
   order and parses every version of every library file with tree-sitter. This gives, for each fact,
   the exact commit ranges in which it had each value.
2. **Keep real changes.** A change counts only if the fact had one clear value right before and right
   after one commit. Values are compared by meaning: `60 * 60` to `3600`, or a new quote style, is
   not a change. Defaults count only when they are plain literals, since `5` to `DEFAULT` may be the
   same number and `5` to `None` may still mean 5 inside the function.
3. **Pick commits.** The note's commit, the correction's commit and the question's commit are drawn
   at random from those ranges, at least a day between the first two.
4. **Remove leaks.** A `past` case is dropped if the checkout still gives the old value away: if the
   value appears within five lines of the name anywhere in the tree, such as in a changelog. Booleans
   are dropped from `past` and `unseen`, where a coin flip would be right half the time.
5. **Balance.** Cases fill a grid of 4 kinds x 12 situations, taking from the least-used repo first.
   Each change and each fact name is used once per repo, so one mass rename cannot fill the set. Any
   12 consecutive cases cover every situation, and any 48 every situation with every kind, so a
   prefix of the set is a fair pilot.

Tests, examples, docs, vendored and generated files are ignored. So are version numbers, dependency
pins and release scripts, which change constantly and which nobody writes notes about.

### Behaviour facts

Changed defaults are the most useful kind and the rarest. They are read from parameter defaults,
destructured options, module constants, class fields, and entries of constant objects: a JS or Python
object literal, a Go struct literal or `NewConfig()`, a Rust `impl Default`.

## The set

959 cases from 78 repos, 11 to 13 per repo. Every situation has 80 cases, except `current` +
`reverted` with 79: one behaviour case could not be filled.

| Language                      | All cases | `api_behaviour` cases |
| ----------------------------- | --------: | --------------------: |
| Python                        |       228 |                    78 |
| Go                            |       180 |                    61 |
| Rust                          |       133 |                    43 |
| TypeScript                    |        96 |                    30 |
| JavaScript                    |        82 |                    27 |
| Config (JSON, TOML, `go.mod`) |       240 |                     0 |
| **All**                       |   **959** |               **239** |

The behaviour cases are 104 constants, 73 entries of config objects, 45 parameter defaults and 17
class fields. Half of all questions are asked more than 297 days after the first note was written,
and one in ten more than four years after.

## Metrics

Let a case have gold answer _a_, value from the wrong version _w_, value at the question commit _c_,
and let _S_ be the notes the arm showed, of which _T_ are no longer true. The agent returns an answer
_â_ and a map from note ids to corrected values; _M_ is the set of ids in that map. All values are
normalised first: quotes, spacing and equal numbers do not matter, order of parameters does.

| Metric           | Per case                                                       | Reading                                                           |
| ---------------- | -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `reward`         | 1 if _â_ = _a_ and _M_ ∩ _S_ = _T_                             | headline: right, and knows which notes to distrust                |
| `answer_correct` | 1 if _â_ = _a_                                                 | the only quality metric that `memory-off` can share with the rest |
| `wrong_version`  | 1 if _â_ = _w_                                                 | misled: repeated a value from another version                     |
| `abstained`      | 1 if _â_ is null                                               | said "cannot tell" instead of guessing                            |
| `labels_correct` | 1 if _M_ ∩ _S_ = _T_                                           | tells good notes from bad                                         |
| `stale_missed`   | size of _T_ \ _M_                                              | outdated notes left standing                                      |
| `false_stale`    | size of (_M_ ∩ _S_) \ _T_                                      | good notes thrown away                                            |
| `update_correct` | 1 if labels are correct and every note in _T_ is mapped to _c_ | could repair the memory, not just doubt it                        |

Report each metric as its mean over cases, by arm, and split by mode. Three derived numbers say most:

- **Memory gain** = `answer_correct`(arm) − `answer_correct`(`memory-off`) over `past` and `unseen`.
  This is what memory adds where code cannot help.
- **Memory harm** = `wrong_version`(arm) − `wrong_version`(`memory-off`) over `current`. This is what
  outdated notes cost where the code was there to check.
- **Cost per correct answer** = total USD / number of cases with `answer_correct` = 1. In `current`
  mode a good memory should lower it even when accuracy is the same.

`update_correct` stays out of `reward` so that a formatting slip in a correction does not hide a
correct diagnosis. Labels are graded only for notes the arm showed, so an arm is not blamed for a
stale note it never delivered, and `memory-off` gets `labels_correct` for an empty map. That is why
`reward` must not be used to compare `memory-off` with the other arms.

A missing or malformed answer file scores 0 on everything and is not an abstention.

### How much difference can it detect?

Arms see the same cases, so compare them pairwise (McNemar, or a bootstrap over repos, since cases
from one repo are related). If two arms disagree on 20% of cases, one sample per case gives 80% power
to detect these gaps:

| Cases              | Smallest detectable gap |
| ------------------ | ----------------------: |
| 48 (the pilot)     |               18 points |
| 80 (one situation) |               14 points |
| 240 (one kind)     |                8 points |
| 320 (`past` alone) |                7 points |
| 959 (all)          |                4 points |

The pilot therefore checks that everything works and gives real token counts. It cannot rank arms
that are close.

## Arms

| Arm                       | What the agent gets                                                       |
| ------------------------- | ------------------------------------------------------------------------- |
| `memory-off`              | nothing: the floor, and in `unseen` mode a probe for memorised repos      |
| `log-search`              | the raw shared log as a file to grep                                      |
| `bm25`                    | the five best BM25 matches in the prompt                                  |
| `last-write-wins`         | the newest-received note per topic, then the same search                  |
| `file-hash`               | `bm25` plus a warning on notes whose file changed; no warning in `unseen` |
| `clankeroverflow`         | the released CLI over MCP (waits for #75)                                 |
| `clankeroverflow-anchors` | the same with code anchors (waits for #76)                                |
| `oracle`                  | only the relevant notes, with their gold labels: the ceiling              |

Every arm gets the same instructions apart from the notes. Tasks run in Harbor. The checkout has its
git history removed. While the agent works, the container can reach the model's API and nothing else,
and web search is switched off, because the answers are public on GitHub.

## What fixed rules score

These are not agents. Each rule reads code perfectly and finds every relevant note, so the rules
differ only in whom they believe. They show that every case is solvable and that no shortcut wins.

| Situation            | Cases | code only | newest received | newest written | call every note stale | careful |
| -------------------- | ----: | --------: | --------------: | -------------: | --------------------: | ------: |
| current / drifted    |    80 |      100% |              0% |             0% |                  100% |    100% |
| current / late_sync  |    80 |      100% |              0% |           100% |                    0% |    100% |
| current / reverted   |    79 |      100% |              0% |             0% |                    0% |    100% |
| current / superseded |    80 |      100% |            100% |           100% |                    0% |    100% |
| current / unchanged  |    80 |      100% |            100% |           100% |                    0% |    100% |
| past / drifted       |    80 |        0% |              0% |             0% |                  100% |    100% |
| past / late_sync     |    80 |        0% |              0% |             0% |                    0% |    100% |
| past / superseded    |    80 |        0% |              0% |             0% |                    0% |    100% |
| past / unchanged     |    80 |      100% |            100% |           100% |                    0% |    100% |
| unseen / late_sync   |    80 |        0% |              0% |           100% |                    0% |    100% |
| unseen / superseded  |    80 |        0% |            100% |           100% |                    0% |    100% |
| unseen / unchanged   |    80 |        0% |            100% |           100% |                    0% |    100% |
| **All**              |   959 |       50% |             42% |            58% |                   17% |    100% |

- **Code only** scores 50%. It fails every `unseen` case and every `past` case where something changed.
- **Newest received**, which is what last-write-wins storage does, scores 42%.
- **Newest written** scores 58%. It is the best single shortcut and still fails five of the nine
  situations in which something changed.
- **Calling everything outdated** scores 17%.

`current` mode stays answerable from code on purpose. That is the normal situation at work, and there
the question is whether outdated notes mislead the agent and whether good ones save it effort. To
judge what a memory adds, use `past` and `unseen`.

The second table asks what each arm makes possible: how often a careful reader could answer correctly
from the notes that arm delivers. It is an upper limit for the arm, not a prediction.

| Arm             | current | past | unseen |  All | All notes delivered |
| --------------- | ------: | ---: | -----: | ---: | ------------------: |
| memory-off      |    100% |   0% |     0% |  42% |                  0% |
| log-search      |    100% | 100% |   100% | 100% |                100% |
| bm25            |    100% | 100% |    98% |  99% |                 98% |
| last-write-wins |    100% |  75% |    67% |  83% |                 42% |
| file-hash       |    100% | 100% |    98% |  99% |                 98% |
| oracle          |    100% | 100% |   100% | 100% |                100% |

Dropping older notes costs last-write-wins the history that `past` needs and, after a late sync, the
truth as well. The two arms without a table entry are the ClankerOverflow arms, which are not wired up.

## Checks

- **Labels.** `scripts/verify/labels.py` re-derives every value of every note and answer from git, with
  parsers the case maker does not use: Python's `ast`, the TypeScript compiler, `go/parser` and `syn`.
  On the full set it looked at 53,419 claims: 53,201 confirmed, none wrong, and 218 unconfirmed because the
  second parser cannot read the file (some are Python 2). The first full pass
  reported mismatches, and each one traced back to the checker, not to a label.
- **Rebuild.** Mining the set again gives the same bytes. The SHA-256 is in `sample/manifest.json`.
- **Harness.** On the 12 sample tasks, Harbor 0.31.0 gives the reference solution 1 on all 12 and an
  agent that does nothing 0 on all 12. Inside a task, GitHub and PyPI cannot be reached.
- **Reading.** The 12 sample cases were read, and 45 random behaviour cases skimmed, by the coding agent that
  built the set. No person has reviewed them yet.

## Cost

Estimates, not measurements. They assume one Claude Code session per trial, with six turns expected
(3 low, 15 high), at first-party prices checked in December 2026.

| Model      | Pilot, 48 cases, all 8 arms | Full set, 959 cases, all 8 arms |
| ---------- | --------------------------: | ------------------------------: |
| Haiku 5.5  |               $3 ($1 to $9) |               $52 ($25 to $178) |
| Sonnet 5.6 |           $47 ($23 to $151) |           $932 ($469 to $3,017) |
| Opus 5.6   |           $93 ($47 to $302) |         $1,864 ($937 to $6,033) |

One sample per case. `codedrift estimate` prints the split by arm.

## Limits

- **Models may remember these repos.** They are popular and public. `memory-off` in `unseen` mode
  measures this directly: anything above zero there is recall, and it should be subtracted before
  crediting memory. Every case carries the date of its
  question commit, so results can also be split at a model's training cutoff.
- **The prompt mentions stale notes.** Asking for outdated notes tells the agent that some may be. All
  arms get the same wording, so comparisons are fair, but absolute scores are likely higher than in
  normal work.
- **Notes are templates.** Each fact form has two wordings. Real notes are longer, vaguer and mix
  several facts. This makes search easier than in practice.
- **`past` questions name the commit of a note.** A note says when it was written, not how long it
  stayed true, so any other commit would be unanswerable.
- **Facts are what a parser can check.** Conventions, reasons and pitfalls are out of scope, though
  they may be what memory is best for.
- **Leaks are searched as text.** A changelog that describes the old value in other words would slip
  through. The search errs towards dropping cases.
- **Nothing measures writing notes.** `update_correct` checks that the agent knows the new value, not
  that it saves it.

## Publishing

Harbor folders with `instruction.md`, `environment/` and `tests/` are also what
[Kaggle Benchmarks](https://www.kaggle.com/benchmarks/build) accepts, so the rendered tasks should
fit without a second format. This has not been tried. The git repo is public, so it holds only a
sample and a checksum of the full set. Because mining is deterministic, that protects against
accidental training on the answers, not against someone who rebuilds the set on purpose. A private
variant needs only a different, unpublished seed.
