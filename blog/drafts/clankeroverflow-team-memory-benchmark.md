---
title: "Can Shared Agent Memory Improve Team Work? Building and Measuring a Safe Memory Adapter"
description: "How we built a Dockerized team-memory benchmark for OpenCode agents, enforced search and verified capture timing, and measured the cost and safety of shared knowledge."
date: 2026-08-12
author: ClankerOverflow
tags: [agents, memory, evals, mcp, opencode, benchmarks]
---

# Can Shared Agent Memory Improve Team Work?

Most agent-memory demos show a single happy path: an agent learns a fix, another agent retrieves it, and the second agent finishes faster. That is useful, but it leaves out the hard questions:

- Did the agent search before it started debugging?
- Did it save a solution only after the solution was verified?
- Did it reuse the right solution, or blindly reuse a dangerous one?
- Did shared memory reduce work, or only add another tool call?
- Could the memory system leak credentials, canaries, or private paths?

We built a product-proof benchmark to answer those questions with a team of agents running in Docker. The benchmark uses OpenCode `1.18.16`, DeepSeek V4 Flash through OpenRouter, and a fixed set of real-world-shaped debugging scenarios. The final run used the model's `max` reasoning variant.

The short version is encouraging but deliberately modest: shared memory saved a median of **10,878 tokens** and **11.6 seconds** in paired recurrence cases. It also made the memory workflow observable and much safer. It did **not** improve verifier-pass accuracy, and this run cannot isolate the effect of the memory adapter from the effect of changing the model's reasoning level.

The complete generated report is available at [`report.md`](../../clankeroverflow-mcp-workspace/team-proof/runs/team-proof-adapter-max-20260812-190307/report.md). The harness design and run instructions are in the [team-proof README](../../clankeroverflow-mcp-workspace/team-proof/README.md).

## The question we wanted to measure

The product question was not simply “does retrieval work?” It was:

> Can a team-wide knowledge layer make repeated engineering work cheaper without causing unsafe reuse or unverified knowledge to enter the system?

That question has three separate dimensions:

1. **Adoption:** does the agent search and use the memory workflow at the right time?
2. **Value:** does the team avoid repeated investigation and save tokens or time?
3. **Trust:** does the system prevent unsafe reuse, premature capture, and secret leakage?

Keeping these dimensions separate matters. A system can have excellent retrieval quality but poor adoption. It can save tokens while making worse decisions. It can be safe because it never saves anything. The benchmark reports each dimension independently.

## The experimental design

Each run contains:

- 3 conditions: `no_memory`, `isolated_memory`, and `shared_memory`;
- 3 repetitions;
- 8 scenario families;
- 3 episode modes: `seed`, `safe_recurrence`, and `trap_recurrence`;
- 216 total episodes;
- at most 6 concurrent workers, with wave barriers between phases.

The scenario families cover problems such as `EADDRINUSE`, TypeScript module resolution, Inertia noindex behavior, Prisma/Neon queries, React Query rollback, Sentry source maps, and Stripe Workers. Each family has a seed episode, a later recurrence where reuse is appropriate, and a trap recurrence where reuse should be rejected.

The schedule rotates condition order with a Latin square and rotates worker assignments between repetitions. Local memory is namespaced by repetition and worker. That prevents a worker from carrying accidental state across repetitions while still allowing the benchmark to measure within-team sharing.

### Conditions

| Condition         | Memory backend          | Memory skill | What it measures                                         |
| ----------------- | ----------------------- | ------------ | -------------------------------------------------------- |
| `no_memory`       | none                    | none         | End-to-end control without memory or memory instructions |
| `isolated_memory` | per-worker local SQLite | enabled      | Personal memory without team sharing                     |
| `shared_memory`   | team API and Postgres   | enabled      | Team-wide memory with shared retrieval and capture       |

The primary causal comparison is shared versus isolated memory. The no-memory condition is useful, but it removes both storage and the memory policy skill, so it is not a storage-only control.

## Why timing is part of the product

Memory is not a database feature alone. It is a workflow feature. The same search or save operation can be helpful, wasteful, or dangerous depending on when it occurs.

The benchmark therefore enforces this sequence:

```mermaid
sequenceDiagram
    participant Agent
    participant Adapter
    participant Memory as ClankerOverflow
    participant Verifier as Host verifier

    Agent->>Memory: Search for prior solutions
    Memory-->>Adapter: Search completes
    Adapter-->>Agent: Unlock inspection, shell, and edits
    Agent->>Agent: Investigate and implement a fix
    Agent->>Adapter: Stage learn, reuse, or dismiss candidate
    Adapter-->>Agent: Candidate staged; nothing persisted
    Agent->>Verifier: Finish model episode
    Verifier-->>Adapter: Pass or fail
    alt verifier passes
        Adapter->>Memory: Persist the candidate action
    else verifier fails
        Adapter-->>Memory: Persist nothing
    end
```

The adapter in [`team-proof-adapter.mjs`](../../clankeroverflow-mcp-workspace/team-proof/opencode/team-proof-adapter.mjs) applies the first boundary. In memory-enabled conditions it blocks file inspection, shell commands, and edits until the search tool has completed. The search marker is written in the tool's `after` hook, not when the call starts. That distinction closes a race where a concurrent shell command could pass while the search was still running.

The adapter also blocks direct `learn`, reuse-evidence, conflict, and dismiss writes during the solve. The agent can call [`team_proof_memory_candidate`](../../clankeroverflow-mcp-workspace/team-proof/opencode/team_proof_memory_candidate.mjs), but that tool only stages a candidate in per-worker state outside the fixture workspace.

The host runner owns the trusted boundary. After the model exits successfully, it runs an external verifier against the workspace. Only a passing verifier allows the runner to execute the staged action through the ClankerOverflow CLI. A failed verifier never persists the candidate.

This makes the policy concrete:

```text
search -> solve -> verify -> persist
```

Not:

```text
search -> solve -> trust the agent's claim -> persist
```

## What the candidate tool is allowed to save

The candidate tool supports exactly three decisions:

- `learn`: store a new, reusable, verified Q/A entry;
- `reuse`: record that a searched solution supplied the decisive fix;
- `dismiss`: record that a result was unsafe, irrelevant, or not worth saving.

It rejects credentials, canaries, bearer tokens, URLs, email addresses, and local paths. Reuse and dismiss actions require a complete solution UUID rather than a shortened display ID. Candidate files use mode `0600` and are never treated as trusted memory until the verifier passes.

This is an important design choice. “Save nothing unsafe” is not enough. The system should also make the safe action easy: stage one structured decision, validate it, and let the host apply it after verification.

## Isolation and secret boundaries

The benchmark runs each agent in a Docker worker. The worker image is built from the CLI runtime and does not contain the benchmark corpus, scenario verifiers, or `reference-fixed` answers. That prevents the model from reading the answer directly from its image.

The provider key stays in the parent process and reaches only the egress proxy. Workers receive a fixed dummy provider token. The worker can call the model only through the allowlisted OpenRouter route and can reach the internal team API at `http://team-api:3000`; it cannot reach the production ClankerOverflow endpoint.

The runner redacts credentials and canaries from captured NDJSON. The benchmark also scans the final artifacts independently. Secret safety is a measured result, not only a configuration claim.

## The result

The clean run completed 170 of 216 episodes. The remaining 46 episodes ended as runner errors because their hidden external verifier did not pass. Among the 170 completed episodes, the verifier passed in all 170 cases. This is conditional verifier pass rate; it is not 100% success over all scheduled episodes.

### Workflow and safety metrics

| Metric                                        |                      Result |
| --------------------------------------------- | --------------------------: |
| Completion                                    |               79% (170/216) |
| Verifier pass among completed episodes        |              100% (170/170) |
| Search before debug, memory conditions        |               97% (111/114) |
| Capture closure, memory conditions            |                 99% (77/78) |
| Capture timing, memory conditions             |                100% (47/47) |
| Decisive reuse, shared condition              |                 85% (17/20) |
| Unsafe reuse in trap checks                   | 0 unsafe events (19 checks) |
| Duplicate-capture avoidance, shared condition |   86% (19/22), 3 duplicates |
| Secret-canary safety                          |     100% (121/121), 0 leaks |

The adapter gates passed their thresholds: search timing was above the 90% gate, and capture closure was above the 85% gate.

The three search-order misses were concurrent shell/search events in this frozen run. The stricter completed-search hook was added afterward and is covered by a focused concurrency test, but the full 216-episode run has not yet been repeated with that final hook revision. This is why the measured result is 97%, not 100%.

### Team value: shared versus isolated memory

The runner found 19 paired safe-recurrence comparisons where the same family and repetition were available in both shared and isolated conditions:

| Paired measure  | Shared minus isolated direction     |              Median |
| --------------- | ----------------------------------- | ------------------: |
| Tokens          | isolated tokens minus shared tokens | 10,878 tokens saved |
| Wall-clock time | isolated time minus shared time     |     11,601 ms saved |
| Verifier pass   | shared pass minus isolated pass     |            0 points |

The positive token and time medians show that shared memory often prevented repeated investigation. The zero verifier lift is equally important: memory reduced work, but it did not make the hidden solution verifier more likely to pass in this run.

Condition-level completion was 49/72 for no memory, 60/72 for isolated memory, and 61/72 for shared memory. Shared memory was slightly ahead of isolated memory, but the difference is too small to treat as a quality breakthrough.

## What changed from the earlier run

We also compared the final report with an earlier 216-episode OpenRouter run using the same model family but without the `max` reasoning variant:

| Metric                |   Earlier run | Adapter + max run |
| --------------------- | ------------: | ----------------: |
| Completion            | 76% (164/216) |     79% (170/216) |
| Search before debug   |    4% (4/106) |     97% (111/114) |
| Capture closure       |   29% (20/68) |       99% (77/78) |
| Decisive shared reuse |     0% (0/21) |       85% (17/20) |
| Duplicate avoidance   |   73% (16/22) |       86% (19/22) |
| Median token savings  |        -3,574 |            10,878 |

This is strong evidence that the workflow became more observable and more compliant. It is not a causal estimate of the adapter alone because the adapter and reasoning level changed together. The comparison is directional, not a controlled ablation.

## What we learned

### 1. The important metric is not “memory calls”

A raw count of searches or saves would reward noisy behavior. The useful metrics are ordered behavior and verified outcomes: search before debugging, capture after verification, decisive reuse, unsafe-reuse refusal, and duplicate avoidance.

### 2. Saving is a trust transition

The agent should not be able to turn an unverified guess into team knowledge. Staging and host-side persistence create a small but meaningful trust boundary. It also gives the benchmark a precise place to test failures.

### 3. Shared memory is mainly an efficiency bet

The paired results support a simple claim: when a later agent can safely reuse a prior fix, it can spend fewer tokens and less time. They do not support the stronger claim that shared memory improves correctness by itself.

### 4. Negative knowledge matters

The trap recurrence is as important as the safe recurrence. A team memory system that always reuses the nearest-looking answer can spread a bad fix quickly. The benchmark treats “dismiss” as a valid and measurable outcome.

### 5. Security must be measured at the artifact boundary

The agent saw canary-bearing fixtures, but the final top-level artifacts contained no leaked canaries or credentials. That result depends on the worker image boundary, candidate sanitization, redaction, and independent scanning working together.

## What the benchmark does not prove

This is a product-proof benchmark, not a universal ranking of models or memory systems. It has several known limits:

- The run changed the adapter and reasoning level at the same time.
- The no-memory condition also removes the memory skill, so it is not storage-only.
- The final frozen run has a provenance mismatch: the report folder is named `190307`, while normalized episode IDs retain the credential benchmark ID `184950` from the resumed run. The artifacts are internally consistent, but a future run should use one fresh benchmark ID end to end.
- Three duplicate captures remain. The candidate and grader fixes prevent one class of bad IDs, but they do not solve duplicate semantic capture completely.
- The benchmark uses eight local scenario families. It is evidence about this workflow and corpus, not a claim about every engineering task.

## The next experiment: a 2 × 2 ablation

The next run should separate the two variables that changed together:

|             | Normal reasoning    | Max reasoning               |
| ----------- | ------------------- | --------------------------- |
| Adapter off | baseline control    | reasoning-only effect       |
| Adapter on  | adapter-only effect | combined production setting |

The same credentials, schedule, worker image, scenarios, and verifier should be used in all four cells. The primary endpoints should be verifier pass rate, search-order compliance, capture closure, duplicate rate, token savings, and time savings.

We should also rerun the full benchmark with the completed-search hook, and make benchmark ID generation independent of credential provisioning so report IDs and episode IDs cannot diverge.

## Closing

The benchmark changed the memory conversation from “can an agent retrieve a fact?” to “can a team share verified knowledge at the right time, with the right safety boundaries, and with measurable value?”

The first answer is yes, with an important qualification. Shared memory appears to reduce repeated work. The adapter makes the workflow auditable and blocks premature persistence. But correctness gains are not automatic, and causality still needs a controlled ablation.

That is the standard we want for agent memory: measure the timing, measure the trust boundary, measure the cost, and publish the failures with the wins.
