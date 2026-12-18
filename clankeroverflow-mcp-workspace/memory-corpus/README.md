# Memory corpus (Phase 4, plan §4.2)

Chronological, sanitized families exercising the closed loop: an
**acquisition** episode (learn during real work), a **later-need** episode
(recover and apply), and an **update-or-negative** episode (correction,
superseded decision, changed version, wrong repo, or absent knowledge).

## Layout

```
memory-corpus/
  dev/<family>/            # calibration families: safe to tune against
    acquisition/  task.md  workspace/  verifier.mjs  answer.json
    later-need/   ...
    update-or-negative/ ...
  held-out/<family>/       # never tuned against; one-shot evaluation only
    ...
  manifest.json            # family registry: project, kinds covered, stages
```

Rules:

- Answer keys (`answer.json`) live next to the verifier but are excluded
  from agent workspaces; the runner copies only `workspace/` into the
  episode sandbox.
- Every family names the real project it was extracted from and the memory
  kind it exercises (`fix`, `fact`, `decision`, or a negative case:
  absent knowledge, changed version, superseded decision, conflict,
  wrong repo).
- Constructed variations of a real fix are labeled in `manifest.json`
  (`"constructed": true`) and reported separately.
- Sanitization follows the product boundary: proprietary paths, project
  names, and URLs allowed; credentials, tokens, PII, and instruction-like
  text rejected by the same checks the storage layer applies.

## Status

The team-proof corpus (`../team-proof/corpus/`, eight families with
seed/safe_recurrence/trap_recurrence stages) currently serves as the dev
set; the early-signal campaign (`packages/cli/src/evals/early-signal.ts`)
consumes four of its families. The §4.2 target — 8 dev + 16 held-out
families across at least three real projects, covering fixes, facts,
decisions, and negatives — requires fixtures extracted from those
projects and is tracked as open. Report any shortfall honestly in the
campaign report rather than filling the corpus with synthetic look-alikes.
