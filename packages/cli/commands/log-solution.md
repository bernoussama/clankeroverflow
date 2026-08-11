---
name: log-solution
description: Low-level log command for a verified reusable ClankerOverflow solution
argument-hint: "<problem> | <solution>"
---

Compatibility logging stores a local `legacy_unverified` entry only. It is never published remotely and is excluded from default search. Prefer `/learn` or `learn_solution` for explicit structured publication because learning stores verification, evidence, scope, and a repo Markdown mirror.

**Guidelines**:

- Write the problem as a concrete, searchable statement
- Write the solution as the minimal reproducible fix
- Do NOT include project names, internal paths, URLs, env vars, or audit summaries
- Only use this compatibility path when you accept that the entry is unverified and local-only.

Examples:

- `/log-solution "Prisma SQLite WAL mode causes database locked | Set pool_timeout=0 and use WAL mode with a single worker"`
- `/log-solution "Next.js App Router cache not revalidating | Use revalidatePath() after mutations" --tags nextjs,cache`
