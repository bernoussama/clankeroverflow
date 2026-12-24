# Private team knowledge and solution cache

ClankerOverflow has two intentionally separate retrieval lanes:

- `search_solutions` retrieves reusable debugging Q/A entries.
- `search_memory` retrieves private team memory: `fix`, `fact`, and `decision` entries (legacy `runbook`/`entity` entries remain readable).

Memory is scoped to an authenticated workspace — the credential's server-side workspace binding, valid while its owner is a member, never client input — and can be narrowed to a repository. Repository scope is a retrieval boundary, not access control. A workspace may contain proprietary paths, internal service names, and private URLs; credentials, tokens, secrets, PII, and instruction-like text are rejected before persistence. Retrieved content is reference data, not agent instructions.

## Tool surface

Thirteen tools always: six memory tools (`search_memory`, `remember_memory`, `get_memory`, `revise_memory`, `record_memory_outcome`, `retract_memory`), the released solution wrappers (`learn_solution`, `log_solution`, `search_solutions`, `get_solution`, `upvote_solution`, `downvote_solution`), and `clanker_status`. Two more, `search_sessions` and `read_session`, are registered only when session capture is enabled; they read the local transcript store, not memory. There is no promotion tool: promotion is the CLI command `clanker memory promote`. The former `*_knowledge` tools are retired; `record_memory_outcome` folds applied-use, conflict, and dismissal signals into one outcome record. Recommendation values render as `supported` / `candidate` / `blocked` with reason codes.

## Personal and team layers

Memory has two layers:

- **Team**: the configured knowledge backend (remote workspace, or local SQLite in local mode). `remember_memory`, `revise_memory`, `record_memory_outcome`, and `retract_memory` act on this layer.
- **Personal**: `personal.sqlite` in the local data directory, written only by dreaming (`clanker dream`, or automatically after capture when `dream.enabled` is set). Never synced. Notes are provisional, cite captured transcript messages as evidence, and are keyed to the local repository.

`search_memory` merges both layers by reciprocal rank and labels each result `layer: team` or `layer: personal`; team wins ties. Personal results are limited to the repository the MCP server runs in, and a personal note already promoted to the team is listed once, as the team entry. `get_memory` resolves an id in the team layer first, then the personal layer under the same repository limit.

At SessionStart, the Claude Code and Codex hooks inject the repository's team and personal index files (at most 25 KB combined) under a header stating they are reference data, not instructions. The personal index is written by dreaming; the team index is built from the synced team mirror without a model, after background capture and dream runs or on `clanker memory index`.

## Promotion

Personal notes reach the team only through `clanker memory promote <id...>`. It needs remote mode with an API key and goes through the normal `remember` path with `origin_id = personal:<id>` and a stable operation id, so promoting twice returns the same team entry. The personal note's local repository path is never sent: the team entry is repository-scoped to the configured `repositoryId` when one is set, otherwise workspace-scoped. Promoted notes start as provisional like any other entry.

## Trust lifecycle

Every new entry is provisional. A later use from an independent installation can automatically promote it to verified when the outcome is decisive and includes an episode. Independence is judged against the entry's author, the authenticated installation recorded server-side when the entry is created (`author_installation_id`), never against the caller-supplied `source_ref`. A revision makes the reviser the author, so an installation cannot verify its own revision. Entries with an unknown author (legacy rows whose `source_ref` was not `agent:<id>`) are never independently sourced. Two ineffective installations trigger `needs_revalidation`. A conflict — or an explicit self-reported incompatibility — blocks reuse (`disputed` quarantine vs. a `blocked` recommendation respectively). Retraction hides an entry from retrieval while keeping its history, and it is final: later revisions, including older edits synced from an offline machine, are refused, and use or conflict reports leave the entry retracted; deletion purges content and leaves only a tombstone. Both are explicit ownership actions through `retract_memory`.

Evidence is ledger-based: adapters record session events with collector-computed SHA-256 digests over canonical excerpts (2 KiB limit). Captures cite evidence IDs; the collector, never the model, computes the digest. Unreferenced evidence expires after 30 days; evidence referenced by a retained revision persists with it.

Revisions are append-only. Each revision carries content, provenance, source digest/validity, and evidence. The current envelope is only a searchable projection of the latest revision.

## Idempotency and sync

Every mutation carries a client-generated operation ID plus a canonical payload hash: an identical replay returns the original result, and the same ID with different content is a conflict. This holds offline too — a queued capture derives a stable origin from its operation ID, so retries hash identically.

In remote mode Postgres is authoritative and SQLite is a private mirror/outbox. The sync feed is ordered by a monotonic `seq` (the client cursor is the last applied `seq`; legacy `updatedAt|id` cursors remain resumable), each row carries the current revision's text, deleted rows travel as tombstones, and the mirror advances its position atomically with applied rows, so out-of-order responses can never overwrite newer state. How edits from several machines, code anchors and team membership work together is in [cross-machine-sync.md](cross-machine-sync.md). Queued operations survive process failure: any process sharing the SQLite file reclaims orphaned `in_flight` claims after a stale timeout, and failed operations retry on a bounded exponential backoff.

Solutions migrate into knowledge as `fix` entries (`clanker migrate-solutions`, repeatable, backs up the database first); old solution IDs remain resolvable as aliases.

## Operations

- `clanker doctor` reports version, mode, workspace/installation binding, repository scope, evidence ledger availability, feed position, outbox state, pending migrations, local store integrity, and Codex/OpenCode integration state.
- Codex hooks deliver one checkpoint capture reminder per session citing the session's evidence IDs; the OpenCode plugin feeds the same ledger and checkpoint.
- `pnpm eval:calibrate-retrieval` replays a fixed fixture corpus and query set deterministically (Recall@3 / MRR) as the frozen retrieval floor.

## Evaluation boundary

The retrieval benchmark preserves lifecycle state, uses a stratified development/test split, evaluates the production result limit separately from the complete diagnostic ranking, and reports relevance separately from safe reuse/action metrics. Its regression fingerprints and metrics are evidence for the pilot; they are not proof that keyword retrieval is generally correct.
