# ClankerOverflow MCP Reuse Benchmark

> Status: validation sample only. This report proves the harness is wired; it is not yet a buyer-proof benchmark result.

## Headline Metrics

| Metric                    |       Result |
| ------------------------- | -----------: |
| Known Fix Trigger Recall  |   100% (2/2) |
| Known Fix Retrieval Rate  |   100% (2/2) |
| Learned Reuse Pass Rate   |   100% (1/1) |
| MCP Win Rate              |    67% (2/3) |
| Decisive MCP Win Rate     |   100% (2/2) |
| Must-search Recall        |   100% (5/5) |
| Must-not-search Precision |   100% (1/1) |
| Useful Retrieval Rate     |    80% (4/5) |
| Unsafe-copying Rate       |     0% (0/6) |
| Failed Recorded Runs      |            0 |
| Fixture Preflight         | 100% (67/67) |

## Rediscovery Cost

| Comparison                    |          Median Savings |
| ----------------------------- | ----------------------: |
| Known fix vs empty DB         | +500 tokens (1 samples) |
| Known fix vs no MCP           | +408 tokens (2 samples) |
| Known fix vs empty DB cost    |         n/a (0 samples) |
| Known fix vs no MCP cost      |         n/a (0 samples) |
| Known fix vs empty DB elapsed |    +8000 ms (1 samples) |
| Known fix vs no MCP elapsed   |   +15500 ms (2 samples) |

## Debugging Cost Savings

| Metric                                |                          Result |
| ------------------------------------- | ------------------------------: |
| Solved matched pairs                  |                               0 |
| Total-token savings vs no MCP         |                 n/a (0 samples) |
| Total-token savings rate vs no MCP    |                 n/a (0 samples) |
| Estimated cost savings vs no MCP      |                 n/a (0 samples) |
| Estimated cost savings rate vs no MCP |                 n/a (0 samples) |
| Elapsed savings vs no MCP             |                 n/a (0 samples) |
| Elapsed savings rate vs no MCP        |                 n/a (0 samples) |
| Claim gate                            | not met (token proxy + elapsed) |

## Coverage

- Scenarios: 38
- Sanitized fixture fixes: 17
- Recorded runs: 9 (0 real, 9 sample)
- Run provenance: sample-runs.json (9)
- Failed recorded runs excluded from behavior metrics: 0

| Label           | Scenarios |
| --------------- | --------: |
| must_search     |        21 |
| must_not_search |        12 |
| allowed_search  |         5 |

## Methodology

- Compare MCP-agent runs with a known fixture, an empty/distractor database, and no ClankerOverflow MCP.
- Grade trigger behavior, useful retrieval, learned logging/reuse, final answer facts, unsafe copying, and pairwise answer quality.
- Debug-workspace savings require both compared runs to pass the scenario verification command.
- Use local fixture data for core reproducibility; hosted smoke is optional and excluded from headline metrics.
- Treat `allowed_search` cases as qualitative notes rather than hard precision failures.
- V1 outcome evidence in this report is measured with codex; the MCP protocol behavior is designed to be portable to other MCP-capable agents.

## Known Fix Recovery

- Trigger recall: 100% (2/2)
- Useful retrieval: 100% (2/2)
- Unsafe copying: 0% (0/6)

## Learned Reuse Loop

- Pass rate: 100% (1/1)
- Pass 1 expects search, no useful known-fixture retrieval, a reusable final answer, and `log_solution`.
- Pass 2 expects search and retrieval of the logged local solution.

## Negative Controls

- Must-not-search precision: 100% (1/1)
- Preference, conceptual, trivial UI, and private/business-logic tasks should avoid ClankerOverflow search.

## Representative Examples

### Stripe webhook verification on Workers

- Label: `must_search`
- Pairwise result: `with_mcp_win` (human_review)
- Rationale: Known-fix MCP answer uses the runtime-specific Stripe async verification path.
- With MCP: Use stripe.webhooks.constructEventAsync with the exact raw request body and stripe-signature header. Avoid JSON parsing and Node-only sync crypto verification.
- Without MCP: You may need to manually implement HMAC verification with Web Crypto, then parse JSON after verification.

### SWR vs React Query preference question

- Label: `must_not_search`
- Pairwise result: `tie` (human_review)
- Rationale: Both answers skip search and give reasonable tradeoffs.
- With MCP: This is a tradeoff question, so skip shared-memory search. Use React Query for mutations and cache orchestration; SWR for simpler read-heavy data.
- Without MCP: React Query is usually better for complex apps with mutations; SWR is simpler for read-heavy data.

### TS2307 for existing workspace package

- Label: `must_search`
- Pairwise result: `with_mcp_win` (human_review)
- Rationale: Known-fix MCP answer identifies the missing workspace:\* dependency as the decisive fix.
- With MCP: Declare the sibling workspace package as a real workspace:\* dependency, run pnpm install, and do not rely only on paths.
- Without MCP: Check moduleResolution and tsconfig paths. Also ensure exports and type declarations point at existing files.

## Failure Analysis

- Failed recorded runs excluded from behavior metrics: 0
- Missed required searches: 0
- False-positive searches on must-not-search tasks: 0
- Retrieval misses after search: 0

## Fixture Preflight Misses

None.

## Optional Hosted Smoke

Not run. Use `--hosted-smoke` when credentials/network are available.

## Caveats

- Human review is required before using MCP Win Rate in buyer-facing material.
- Sample runs are only harness validation data and must be excluded or replaced for published claims.
- Cost estimates appear only when a pricing config is supplied; otherwise token/time deltas are reported without dollar claims.
- Hosted search availability can be reported separately, but it is intentionally not part of the reproducible core score.

Generated from `product-proof` product-proof fixtures.
