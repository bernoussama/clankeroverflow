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
`dream.model` (default a mid-size model, not the largest). No inference cost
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
`memory/<repo-hash>/personal.md`, at most 200 lines / 25 KB. Each line is a
one-sentence fact or rule with the note id for details. The SessionStart
hook injects the personal and team indexes (Claude Code and Codex both
support `additionalContext`). Small on purpose: a wrong line here reaches
every session.

**Retrieval.** `search_memory` searches team and personal notes and labels
which is which.

## Step 3: team promotion

**Explicit only.** Personal notes never reach the team automatically.
`clanker memory promote <id...>` (and a `promote_memory` MCP tool the agent
calls only when the user asks) copies a personal note into the team
workspace through the existing `remember` API. `origin_id` = personal note
id, so promotion is idempotent. The personal note records where it went.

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

## Out of scope

Server-side model calls, embeddings, OpenCode transcripts, a web UI for
promotion.
