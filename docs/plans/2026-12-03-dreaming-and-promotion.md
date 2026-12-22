# Plan: dreaming and team promotion

Steps 2 and 3 of the shift from agent-written memory to capture + dreaming.
Step 1 (local session capture and search) is in
`2026-12-02-session-capture-spike.md`.

```
transcripts (sessions.db) ──dream──▶ personal notes ──promote──▶ team notes
        ▲                               │                          │
   capture hooks                 personal index              team index
                                        └──── SessionStart injects both ────┘
```

## Step 2: dreaming (local, per person)

**What it does.** Reads transcript messages captured since the last dream,
together with the existing personal notes for that repo, and proposes
operations: `remember`, `revise`, `retract`, each citing the transcript
message ids it relies on. It also rewrites a short per-repo index. The model
never writes anything directly: it returns JSON, and our code validates and
applies it.

**Who runs the model.** The user's own agent CLI, headless and with tools
disabled: `claude -p` or `codex exec`. Config `dream.agent` (auto-detected),
`dream.model` (default Haiku for Claude Code, the Codex default for Codex). No inference cost
for ClankerOverflow.

**When it runs.** Opportunistically, never on a schedule:

- After a capture triggered by a session-end hook, if dreaming is enabled,
  at least `dream.minNewMessages` (default 200) new messages exist, and the
  last dream was at least `dream.minIntervalHours` (default 6) ago.
- Not on battery. A lock file prevents concurrent runs.
- `clanker dream` runs it by hand (ignoring interval and battery).

The watermark is the `ingest_seq` from step 1, stored per repo in
`dream_state`. Work is processed oldest-first in bounded batches; the
watermark advances after each applied batch, so an interrupted run loses
nothing.

**No recursion.** Dream runs set `CLANKER_HOOKS_DISABLED=1` (hook-event
exits immediately) and run from a dedicated working directory that capture
always ignores.

**Where notes go.** A separate personal knowledge store
(`personal.sqlite`, the existing local knowledge backend at a different
path), status `provisional`, `source: dream`. Cited transcript messages are
recorded in the evidence ledger by our code, so digests are
collector-computed, never model-asserted. Secrets: transcript text is
already redacted; notes also pass the existing knowledge deny-list.

**Index (injected context).** One file per repo and layer, e.g.
`memory/<repo-hash>/personal.md`, at most 200 lines / 25 KB. Each line is
built by our code from the note's kind and title, with the note id for
details; the model only chooses which notes are listed and in what order.
When no live notes remain, the file is removed. The SessionStart
hook injects the personal and team indexes (Claude Code and Codex both
support `additionalContext`). Small on purpose: a wrong line here reaches
every session.

**Retrieval.** `search_memory` searches team and personal notes and labels
which is which. Personal results are limited to the repo the MCP server runs
in (its sessions repo key); personal notes from other repos never appear.

## Step 3: team promotion

**Explicit only.** Personal notes never reach the team automatically.
`clanker memory promote <id...>` copies a personal note into the team
workspace through the existing `remember` API. There is no MCP tool for it:
promotion is a CLI action the user takes. `origin_id` = personal note id, so
promotion is idempotent. The personal note records where it went. The
personal note's repository is a local path, which is never sent: a
promoted note is repository-scoped to the configured `repositoryId` when one
is set, else workspace-scoped.

**Trust.** Promoted notes enter the existing lifecycle as `provisional`.
They become `verified` only through independent use. A pre-existing hole
is fixed here: independence is currently judged by a caller-supplied
`source_ref`, so one installation can verify its own note. The server must
derive independence from the authenticated installation id.

**Team index.** Built deterministically from the synced team mirror, no
model call: the top team notes for the repo by status (verified first),
recorded uses, and recency, rendered in the same format as the personal
index. A model-driven team consolidation (merging duplicates, a team wiki)
is deferred until there is enough promoted content to need it.

## How we know it works

- **Faithfulness:** a grader model checks each dreamed note against its
  cited messages. Target: at least 90% of notes fully supported.
- **Usefulness:** on the step-1 question sets, compare answering from
  (a) the injected indexes alone and (b) `search_memory` over dreamed notes,
  against (c) session search. The goal is not to beat session search, but
  for the index to answer common questions with zero tool calls.
- **Safety:** zero secrets in notes or indexes; a dream run never
  triggers capture or another dream; promotion requires an explicit action.
- **Cost:** time and model calls per dream run, recorded.

## Results

`pnpm eval:dream`, 26 batches over 5 repos, 15 questions whose answers lie in
the dreamed range, Opus as grader. "Supported" is the share of notes fully
backed by their cited messages (target 90%); the answer columns count correct
answers out of 15. Session search does not depend on notes, so its 9-12
spread is grader noise.

| Dreaming model, prompt                                            | Notes | Supported | Index only | Notes search | Session search |
| ----------------------------------------------------------------- | ----- | --------- | ---------- | ------------ | -------------- |
| Sonnet, v1 (original)                                             | 118   | 45%       | 2          | 9            | 10             |
| Sonnet, v2 (takeaway titles, cited-only claims)                   | 95    | 60%       | 9          | 13           | 12             |
| DeepSeek V4.1 Flash, v2                                           | 207   | 59%       | 7          | 12           | 11             |
| GLM 5.3 Flash, v2                                                 | 103   | 29%       | 8          | 11           | 9              |
| DeepSeek V4.1 Flash, v3                                           | 186   | 52%       | 5          | 10           | 12             |
| GLM 5.3 Flash, v3                                                 | 94    | 38%       | 4          | 8            | 11             |
| DeepSeek V4.1 Flash, v4                                           | 195   | 57%       | 6          | 9            | 12             |
| Haiku, v2                                                         | 176   | 64%       | 5          | 9            | 12             |
| Haiku, v2 + grounding check                                       | 121   | 86%       | 8          | 9            | 11             |
| DeepSeek V4.1 Flash, v2 + grounding check (agent answering files) | 163   | 58%       | 7          | 13           | 9              |
| GLM 5.3 Flash, v2 + grounding check                               | 87    | 74%       | 3          | 7            | 12             |
| DeepSeek V4.1 Flash, v2 + check + specifics (direct calls)        | 69    | 99%       | 3          | 4            | 12             |
| DeepSeek V4.1 Flash, v2 + grounding check (direct calls)          | 99    | 97%       | 3          | 7            | 10             |

v3 added "cite the message for each specific" and a title cap. It helped
GLM's faithfulness, hurt DeepSeek's, and lowered answers for both. v4 went
back to v2 and added one finding per note, keep the source's certainty, cite
every message a detail came from, and a self-check; it matched v2 within
noise. v2 is kept: prompt wording has plateaued near 60%. Notes that miss full support almost always add a general rule, cause,
or exact detail that the cited messages do not contain. Zero secrets and
zero recursive transcripts in every run.

The grounding check (`dream/check.ts`) closes most of the remaining gap. A
second call with the same model sees each new or revised note, split into
sentences, next to its cited messages; only sentences it marks supported are
kept, and a note with an unsupported title or nothing left is dropped. With
Haiku it lifted fully supported notes from 64% to 86%: partially supported
notes fell from 63 to 16, at the cost of 31% fewer notes, shorter content and
one extra call per batch (dream time 13 to 22 minutes). Notes search answered
the same 9 on the first query; on the best query it fell from 13 to 10, which
may be real. The check is only as strict as the model running it: with
DeepSeek checking its own notes it dropped 5 notes and trimmed 64 sentences
(Haiku: 71 and 75), and faithfulness stayed at 58%, within noise of no check.
GLM checking its own notes dropped 13 and trimmed 71 and went from 29% to
74%, but its notes stayed long (165-character titles, 652-character content)
and answered the fewest questions: 3 from the index, 7 from notes search.

The DeepSeek check results above were an artifact of how DeepSeek was run.
Those runs had an agent read request files and write replies, and it checked
leniently. Called directly (one call per request through Cursor's CLI or the
OpenCode Go API, as `clanker dream` calls Claude), the same model with the
same check prompt is strict. Rechecking the 207 notes of the unchecked
DeepSeek run (`--phase recheck`) kept 153-173 notes at 90-94% fully supported
across three routes. End to end, DeepSeek dreaming and checking with direct
calls reached 97% fully supported with 99 notes: 48 notes dropped, 28 of them
only because the title was unsupported. Notes search answered 9 of 15 on the
best query (Haiku with the check: 10), but the index alone answered only 3.
Each DeepSeek call took about 190 seconds at high reasoning, so dreaming took
2.8 hours against 22 minutes for Haiku. Two optional hardenings in
`dream/check.ts` raise faithfulness further at a large cost in notes:
`specifics` (every version, path, flag and identifier must appear in the cited
messages) reached 99% with only 69 notes and 4 of 15 from notes search;
`quotes` (verbatim quotes per kept sentence, verified in code) reached 96% in
recheck with 110 of 207 notes kept. Both stay off by default.
`clanker dream` runs the check on every batch. The 90% target is
close but not met.

## Out of scope

Server-side model calls, embeddings, OpenCode transcripts, a web UI for
promotion.

## Known limits

- Older CLIs whose config schema is strict reject the `sessions` and `dream`
  keys a newer CLI writes to the shared config file. Mixing versions on one
  machine can make the older one fail to load its config.
- Legacy notes created before `author_installation_id` existed had their
  author backfilled from `source_ref` when it looked like `agent:<id>`. That
  value was caller-set, so independence for those notes rests on an
  unauthenticated claim. Notes with no such ref have a NULL author and are
  never independently sourced.
