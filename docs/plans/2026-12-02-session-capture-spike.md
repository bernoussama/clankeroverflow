# Spike: local session capture and search

Part of the shift from agent-written memory to capture + dreaming. This spike
is step one: record agent sessions locally and make them searchable. Dreaming
builds on top of it later.

## Goal

An agent can answer "what did we try / decide about X last week" by searching
past sessions instead of re-investigating.

## Scope

In:

- Claude Code and Codex transcripts.
- Local only. Nothing leaves the machine.
- Capture every repo; search the current repo by default.
- Two MCP tools and a CLI command.

Out (later, or never):

- OpenCode (sessions live in `opencode.db`, a schema that moves often).
- Tool output.
- Sync, team sharing, dreaming, embeddings.

## Sources and parsing rules

We store our own sanitized copy rather than pointing at the source files:
Claude Code deletes old transcripts, and dreaming needs history. A source file
disappearing never deletes what we captured.

**Claude Code** — `~/.claude/projects/<dir>/<session>.jsonl`

- Keep `user` and `assistant` lines. Ignore everything else (`api-request`,
  `attachment`, `cost-state`, `queue-operation`, ...).
- Most `user` lines are tool results (`tool_result` content blocks), not
  things the user typed. Drop those blocks; keep `text` blocks.
- Title comes from the `custom-title` record (latest wins).
- Message id: the line's own `uuid`.
- Subagent sessions (`<session>/subagents/*`, `isSidechain: true`) are
  skipped for the spike. Their useful findings usually come back to the main
  session as a tool result summary.

**Codex** — `~/.codex/sessions/YYYY/MM/DD/*.jsonl`

- Keep `response_item` lines of type `message`, `function_call`, and
  `custom_tool_call`.
- Skip `agent_message` (it duplicates `message`), `reasoning`, tool call
  outputs, and all `event_msg` lines.
- Skip `developer`-role messages (system instructions), and `user` messages
  that Codex injects (environment context, AGENTS.md contents).
- Message id: file id + line number (Codex lines carry no id of their own;
  rollout files are append-only).

A small fixture per harness covers: a multi-block reply, a resumed session,
and a session after compaction.

## Storage

A separate SQLite file, `sessions.db`, next to the existing local DB. Kept
apart so it can be deleted or rebuilt without touching knowledge.

```sql
session (id, harness, native_id, cwd, repo, branch, title,
         started_at, updated_at)
source  (path, inode, offset)          -- bytes already read
message (id,           -- harness id (Claude uuid / Codex file+line), stable
         ingest_seq,   -- local, only increases; dreaming checkpoints on this
         session_id, ts, role, kind, tool_name, text)
  -- kind: text | tool_call
message_fts USING fts5(text, content='message')
```

`ingest_seq` lets dreaming later process "everything since N", even when an
old session is resumed and grows.

## Capture

No daemon. `clanker capture` scans the source directories, reads new lines,
and exits. It runs:

- From the existing Stop / SessionEnd hooks, detached, so the hook returns
  immediately.
- When the MCP server starts (backfill).
- By hand.

Rules:

- A lock file keeps two captures from running at once.
- Only complete, newline-terminated lines are read. A trailing partial line
  waits for the next run.
- New messages, their FTS rows, and the new `source.offset` commit in one
  transaction per file.
- If the inode changed or the file shrank, re-read the whole file. Inserts
  are `INSERT OR IGNORE` on the stable message id, so a re-read never
  duplicates anything.

## What gets stored

- User and assistant text.
- Tool calls: name and input. Inputs are mostly commands and file paths:
  small and useful ("what did we run").
- **Not stored:** tool output, reasoning, images, attachments, API/cost
  metadata. Tool output is where most secrets end up; we add it back only
  if the benchmark shows answers are missing without it.
- A cwd ignore list in config for repos that should never be recorded.

Secret handling uses a secrets-only subset of `memory-core/sanitize.ts`
(PEM, JWT, auth headers, secret assignments, URL credentials, token
prefixes), plus a new rule for JSON-style keys (`"password": "..."`). The
full `sanitizeText` is not used: its phone, PII, and instruction-like rules
would rewrite ordinary transcript text (dates and timestamps match the phone
pattern).

Capture is off by default. `clanker setup` asks.

## Retrieval

- `search_sessions(query, all_repos?, limit)`: FTS5 bm25 over message text.
  Scoped to the current repo unless `all_repos` is set. Returns the best
  match per session: session id, title, date, repo, snippet, and the matched
  message id.
- `read_session(id, around?, start?, limit?)`: paged messages. `around`
  opens at the matched message; a negative `start` reads from the end. Reads
  by id enforce the same repo scope as search.
- `clanker sessions search <query>` for humans.

Retrieved text enters the agent's context, and from there goes to whichever
model provider the agent uses. The setup prompt says so.

Ranking: terms are ORed, and messages containing more of the query terms
rank first, then bm25. `read_session(query)` returns the best-matching
messages of one session with one neighbour each.

Benchmark (20 questions, dev set; strict / any-query / MRR). Baseline
(AND, bm25, 40-message window): 10 / 13 / 0.813. Single changes: porter
stemming 9 / 14 / 0.829; OR fallback only on zero results 12 / 16 / 0.975;
exclude tool_call 9 / 10 / 0.750; tool_call weight 0.3 or 0.1 10 / 12 /
0.813; recency decay 10 / 13 / 0.813 (no effect). Kept, term-coverage then
bm25: 14 / 18 / 0.967; with query-read 15 / 18 (14 / 18 after coverage switched to the FTS tokenizer). Porter and tool_call
down-weighting added nothing on top. Twenty questions, so treat the margins
as noisy; q12 passes only with the positional window, q13 with neither
first-query read.

Held-out set: 20 new questions from sessions not used in the dev set, blind
queries written by a separate agent, no tuning on it. Pre-tuning search
strict 13/20, any 14/20, MRR 0.817; kept search 16/20, 18/20, MRR 0.900;
with query-read strict 18/20, any 20/20. The held-out Codex questions all
come from one repo.

## How we know it works

- 20 questions written from real past sessions, across both harnesses,
  including one where a later session reversed an earlier decision. Each
  question has its answering passage marked. Pass if `search_sessions` plus
  one `read_session` reaches that passage for at least 15.
- A test that seeded secrets in transcripts (including JSON-style keys)
  never reach `sessions.db`.
- Timings: a full backfill of both source directories (and the resulting DB
  size), and a second run with nothing new, since that one runs after every
  session.
