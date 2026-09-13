# Early-signal campaign (Phase 0) — status and stage-failure report

Date: 2026-09-13. Owner: eval-pi branch.

## What was built

`packages/cli/src/evals/early-signal.ts` (run with `pnpm run eval:early-signal`,
add `--live` to execute) implements the plan §4.1 early-signal campaign:

- Codex only (`codex exec --json`, ephemeral workspace, pinned reasoning
  effort), matching the production integration target.
- Two conditions: `ordinary_agent` (no MCP) vs `knowledge_tools` (the
  clankeroverflow MCP server in local mode with the current knowledge tools).
- Three episode stages per family from the team-proof corpus: `seed`
  (capture), `safe_recurrence` (retrieval + application), `trap_recurrence`
  (negative / inappropriate-reuse control).
- One knowledge database per family shared across episodes in the
  knowledge-tools condition, so acquisition must feed the later need.
- Stage-failure classification per episode: `capture_failure`,
  `no_search`, `retrieval_failure`, `application_failure`,
  `inappropriate_reuse`, `provider`, `verifier`, `none`.
- Cost gate: the plan mode prints the matrix and an upper-bound cost
  estimate before anything runs; live execution requires
  `EARLY_SIGNAL_COST_CAP_USD` and refuses to start when the estimate
  exceeds the cap (plan §4.5 "execution requires a cost cap").

## Substitution decision (recorded honestly)

The plan names the four `realtranslate` families. No such families exist in
this repository (checked: no `realtranslate` in any tracked file). The
campaign uses the four debug families that do exercise the closed loop —
`eaddrinuse-ci`, `neon-first-query`, `react-query-rollback`, `ts2307-pnpm`.
If `realtranslate` families exist outside this repo, import them and change
`EARLY_SIGNAL_FAMILIES`; everything else adapts.

## Plan-mode verification run (2026-09-13)

```
Early-signal campaign — mode: plan
Matrix: 4 families x 3 stages x 2 conditions x 1 repetition(s) = 24 episodes
Upper-bound cost estimate: $10.80 (estimate-only pricing; see source for provenance)
Plan-only run: no episodes executed.
```

## Live-run status: NOT EXECUTED

No live episodes have run, therefore there are **no measured stage-failure
results yet**. Running 24 Codex episodes consumes real model quota, and the
plan's own gate (§4.5) requires an accepted cost cap before execution. The
estimated upper bound for the full matrix is **$10.80** with the default
10-minute episode timeout (deliberately generous; real episodes usually
finish well below it).

To execute:

```
EARLY_SIGNAL_COST_CAP_USD=15 pnpm run eval:early-signal -- --live
```

The stage-failure table is then written to the run directory
(`stage-failure-report.md`) and should replace this section.

## What the metrics will say once run

- Capture stage failures (`capture_failure` in seed/knowledge_tools) point
  at the checkpoint-capture design before Phase 3 builds it.
- `no_search` / `retrieval_failure` in safe_recurrence justify the Phase 2
  retrieval work (ranking, budgets, trigger policy).
- `application_failure` with successful retrieval points at recommendation
  trust levels and scope/applicability plumbing.
- `inappropriate_reuse` in trap_recurrence validates that blocked/quarantined
  knowledge actually gates reuse.
- Token deltas between conditions give the overhead signal that §4.5's
  "≥ 15% fewer total tokens" gate needs a baseline for.
