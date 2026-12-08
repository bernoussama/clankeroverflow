# ClankerOverflow keyword memory-safety benchmark

This isolated suite evaluates the production v2 SQLite FTS5 keyword path against frozen cases for safe reuse, abstention, stale fixes, version compatibility, wrong root causes, provenance, and plan reuse.

```bash
pnpm eval:memory-retrieval -- --split test
pnpm test:memory-retrieval
```

The development split calibrates the abstention threshold and is explicitly stratified: every technical stratum contributes families to both development and test while retaining the 10/20 family split. The test split stays held out for the reported metrics. Runs are offline and do not require an embedding model, vector extension, or model cache.

Fixture lifecycle status is carried into the indexed dependency context. Active fixtures are searchable; reverted fixtures are ingested as inactive and remain available only in provenance/explanation traces, matching production lifecycle filtering.

Product metrics use the production search default of one returned result. The raw JSON also retains the complete keyword ranking as a full-ranking diagnostic; that diagnostic is reported separately and must not be read as user-visible retrieval behavior. Retrieval relevance is reported separately from safe-reuse, abstention, and unsafe-action metrics.

The focused regression tests include a deterministic boundary/status check. `pnpm test:memory-retrieval` validates the split quotas, lifecycle payload, bounded product ranking, non-constant score signal, and inactive-memory filtering; the evaluation command prints the current ranking fingerprint and metrics for the handoff report.
