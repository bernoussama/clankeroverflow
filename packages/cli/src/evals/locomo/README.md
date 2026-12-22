# LoCoMo held-out benchmark

ClankerOverflow was developed against LongMemEval, so its LongMemEval score (377/500 with the fair
models) may be flattering. LoCoMo has never been used to develop or tune it. This harness scores the
frozen system on LoCoMo once, next to baselines that go through the same prompt, models and scoring:

- every arm drops compared with LongMemEval: LoCoMo is harder;
- only ClankerOverflow drops: the system was fitted to LongMemEval.

That comparison also needs full LongMemEval runs of the baselines. So far they only exist as
30-question smoke tests.

## Run it

```bash
pnpm eval:locomo estimate                                       # free: counts tokens, calls no model
OPENAI_API_KEY_FILE=/path/to/key \
  pnpm eval:locomo run --headline --approve-usd 18 --run-id r1  # paid
```

The run downloads LoCoMo, builds ClankerOverflow at the frozen commit, searches, answers, judges and
writes `report.md`. It stops before any call that could pass `--approve-usd`. Repeat the same command
to resume. Data goes to `~/.local/share/clankeroverflow-bench/locomo` (`LOCOMO_DATA_DIR` overrides
it). It needs git, pnpm and [uv](https://docs.astral.sh/uv/).

Add `--mem0 paid` to include Mem0 with its extraction on `gpt-4.1-mini`, or `--mem0 local` to use a
model on this machine:

```bash
OLLAMA_CONTEXT_LENGTH=32768 ollama serve    # Mem0's extraction prompt alone is about 7,700 tokens
MEM0_LLM_BASE_URL=http://127.0.0.1:11434/v1 MEM0_LLM_MODEL=<model> \
  pnpm eval:locomo run --headline --approve-usd 22 --run-id r1 --mem0 local
```

## Cost

Token counts from `estimate`, over all 1,986 questions, at OpenAI list prices on 2026-12-22 without
cache discounts. Each arm's cost includes the `gpt-4o-mini` judge.

| arm                            | input tokens | gpt-4.1-mini (frozen) | gpt-6-luna | gpt-6.1-terra |
| ------------------------------ | -----------: | --------------------: | ---------: | ------------: |
| memory off                     |      860,264 |                 $0.85 |      $0.34 |         $2.14 |
| BM25                           |   17,700,093 |                 $7.59 |      $2.02 |        $18.98 |
| ClankerOverflow                |   17,148,391 |                 $7.36 |      $1.97 |        $18.43 |
| **the three arms above**       |   35,708,748 |            **$15.80** |      $4.33 |        $39.55 |
| Mem0 answers (assumed)         |    6,454,500 |                 $3.09 |      $0.90 |         $7.74 |
| Mem0 paid extraction (assumed) |    2,681,396 |                 $1.51 |      $0.40 |         $4.04 |

Input tokens are counted. Output is assumed: 115 tokens per answer, the mean of the LongMemEval fair
run, and 40 per verdict. If every answer hit the 1,000-token limit, each arm would cost $2.81 more on
`gpt-4.1-mini`. Reasoning tokens on the GPT-6 models would also add to their columns. The Mem0 rows
are guesses about memories that do not exist until extraction runs.

OpenAI shuts down `gpt-4.1-mini` and `gpt-4o-mini` on 2027-01-14.

## The held-out rule

`guard.ts` refuses to score LoCoMo when:

- `--headline` is missing: a dev run is the default, and LoCoMo has none;
- a LongMemEval tuning variable such as `CLANKER_MAX_SESSIONS` is set;
- the harness has uncommitted changes;
- the harness changed after a run was scored. `heldout-ledger.json` records each scored run with a
  hash of every file here that can affect a score. Repeats of the same version are fine.

The dataset and the authors' scorer are pinned by SHA-256. There are no flags for a subset of
questions, other models or other retrieval settings, and no score is printed until every arm is
finished. Commit the ledger after each run; editing it by hand shows up in review.

## What is measured

- **Headline:** Mem0's LLM judge ("J score") over categories 1-4, 1,540 questions. It is what memory
  vendors report on LoCoMo, and the closest match to LongMemEval's judged accuracy.
- **Official LoCoMo score:** the authors' `evaluation.py`, downloaded and run unchanged: stemmed token
  F1, plus a check that category 5 (adversarial) answers say "not mentioned". Token F1 punishes full
  sentences, so read it across arms and not as a percentage of questions answered. Memory-off can
  score well on category 5 by knowing nothing.

Both score only the text after `Answer:`.

## Arms

All arms share the LongMemEval fair run's answer prompt, models and limits (`config.ts`).

| arm        | what the model sees                                                             |
| ---------- | ------------------------------------------------------------------------------- |
| `nomemory` | the question alone                                                              |
| `bm25`     | memorybench's BM25 over whole sessions, then over the messages inside each      |
| `clanker`  | ClankerOverflow `75443b2`: its CLI captures the sessions, its search ranks them |
| `mem0`     | `mem0ai` 2.2.1 with local embeddings and storage, top 30 memories               |

BM25 and ClankerOverflow cut the same windows around their matches, so they differ only in ranking.

## Limits to keep in mind

- LoCoMo conversations have 19-32 sessions and up to 30 are shown, so choosing sessions matters less
  than on LongMemEval. A small gap between BM25 and ClankerOverflow is expected.
- The 1,540 questions come from only 10 conversations, so they are not independent.
- Two adaptations were unavoidable: speaker names are written into the messages, because questions
  use them, and the question date is the date of the last session, because LoCoMo gives none.
- Mem0's open-source version ignores message dates and assumes today, so the dates are written into
  its messages with an instruction to use them. It uses local `bge-small-en-v1.5` embeddings, and a
  small local extraction model would make it weaker than Mem0's published setup.

## Sources

- [LoCoMo](https://github.com/snap-research/locomo) (CC BY-NC 4.0): downloaded, never committed.
  `fixture.json` is synthetic.
- [Mem0's judge prompt](https://github.com/mem0ai/mem0) (Apache-2.0) in `judge.ts`.
- [memorybench](https://github.com/supermemoryai/memorybench) (MIT): the BM25 formula and the
  structure of the original LongMemEval harness.
