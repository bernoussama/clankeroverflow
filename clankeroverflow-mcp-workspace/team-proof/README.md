# ClankerOverflow team proof runner

This harness plans 3 conditions (`no_memory`, `isolated_memory`,
`shared_memory`) × 3 repetitions × 8 families × 3 modes (`seed`,
`safe_recurrence`, `trap_recurrence`) = 216 isolated episodes by default. Set
`TEAM_PROOF_REPETITIONS=1,2,3,4,5` (or pass the matching provisioning flag) for
five repetitions and 360 episodes. Each repetition
rotates condition order with a Latin square. Conditions are wave-barriered;
seed batches finish before safe recurrence, and safe recurrence finishes before
trap recurrence. Each batch has at most eight workers, and the three modes for one
family episode always use different worker IDs. Worker assignments rotate by
repetition. Local memory state is namespaced by repetition and worker, so a
worker can retain state within one repetition only.

Planning and dry-run modes only build `plan.ndjson` and a redacted `manifest.json`.
They do not call Docker, OpenCode, the model, or the verifier:

```sh
pnpm exec tsx clankeroverflow-mcp-workspace/team-proof/run.ts --planning --run-id plan-1
pnpm exec vitest run clankeroverflow-mcp-workspace/team-proof/run.test.ts
```

Live runs read a credentials JSON file on the host. The runner selects one worker
key for each episode and injects only that key into the container; the full
credentials file is never mounted or written to logs. Each attempt receives a
fresh workspace copy. OpenCode output is captured as redacted NDJSON and an
external verifier runs after each successful model call.
For live shared-memory runs, the file must contain `repetitions` entries for
every configured repetition, each with the same worker IDs and fresh keys.

Set the OpenRouter key only in the parent process environment. Do not put it in
the credentials JSON file or a repository file. Only the egress proxy receives
the real key. Agent containers use a fixed dummy token, so shell tools cannot
read the provider credential. An HTTP 429 or 5xx model failure gets at most
three total attempts with exponential backoff and bounded jitter.

Memory conditions use a small worker adapter. It blocks file inspection,
shell commands, and edits until a memory search completes. It also blocks direct
learn, reuse-evidence, conflict, and dismiss writes during the solve phase. The
agent can only stage one sanitized candidate in per-worker state. After the
external verifier passes, the host runner executes the candidate through the
Clanker CLI: `learn` with deduplication, decisive `record-use`, or `dismiss`.
Failed verifier episodes never persist their candidates, but the staged decision
still counts in accuracy metrics. Shared-memory seed captures wait until every
seed in that wave finishes, so later seeds cannot search an earlier seed in the
same wave. The no-memory control does not activate this adapter.

The default worker is OpenCode. Pass `--harness pi` to use the Path B Pi worker
(`@earendil-works/pi-coding-agent@0.84.1`) with the same schedule, model, and
hidden verifiers. Pi 0.84.1 has no native MCP client, so the worker extension
registers `clankeroverflow_search_solutions` and `team_proof_memory_candidate`,
then blocks debug tools until search completes, matching the OpenCode adapter.

```sh
pnpm exec tsx clankeroverflow-mcp-workspace/team-proof/run.ts \
  --harness pi \
  --model openrouter/openai/gpt-5.6-luna \
  --run-id "$run_id" \
  --credentials ./team-proof-credentials.json \
  --server-url http://team-api:3000 \
  --max-concurrency 8 \
  --timeout-ms 600000
```

Start the internal database/API, provision the three repetition workspaces
inside that network, and copy the mode-0600 credential file to the host:

```sh
export TEAM_PROOF_UID="$(id -u)"
export TEAM_PROOF_GID="$(id -g)"
export TEAM_PROOF_WORKSPACE="$(mktemp -d)"
export TEAM_PROOF_WORKER_STATE="$(mktemp -d)"
export OPENROUTER_API_KEY="<runtime-only-key>"
compose_file=clankeroverflow-mcp-workspace/team-proof/docker-compose.yml

docker compose -f "$compose_file" up -d postgres team-api egress-proxy
docker compose -f "$compose_file" exec -T team-api /app/node_modules/.bin/tsx \
  /app/clankeroverflow-mcp-workspace/team-proof/provision.ts \
  --benchmark-id "pilot-$(date +%Y%m%d-%H%M%S)" \
  --repetitions "1,2,3,4,5" \
  --output /tmp/team-proof-credentials.json
docker cp "$(docker compose -f "$compose_file" ps -q team-api):/tmp/team-proof-credentials.json" \
  ./team-proof-credentials.json

run_id="team-proof-$(date +%Y%m%d-%H%M%S)"
pnpm exec tsx clankeroverflow-mcp-workspace/team-proof/run.ts \
  --run-id "$run_id" \
  --model openrouter/openai/gpt-5.6-luna \
  --credentials ./team-proof-credentials.json \
  --server-url http://team-api:3000 \
  --max-concurrency 8 \
  --timeout-ms 600000
```

The runner atomically replaces `checkpoint.json` after every terminal episode.
Both passed and failed episodes are terminal and are saved. If the process stops,
use the same run ID and inputs with `--resume`:

```sh
pnpm exec tsx clankeroverflow-mcp-workspace/team-proof/run.ts \
  --resume \
  --run-id "$run_id" \
  --credentials ./team-proof-credentials.json \
  --server-url http://team-api:3000 \
  --max-concurrency 8 \
  --timeout-ms 600000
```

Resume validates the saved schedule fingerprint. It skips every episode in the
checkpoint and starts only episodes that have no terminal record. Keep the same
credentials and repetition workspaces for one run.

The main causal comparison is `shared_memory` versus `isolated_memory` because
both conditions expose the same memory policy skill. The `no_memory` condition
removes both the backend and the skill. Treat it as an end-to-end product
control, not as a storage-only comparison.

The worker is pinned to OpenCode `1.18.16` by digest, or to Pi `0.84.1` when
`--harness pi` is set. It adds Node and builds the
current Clanker CLI inside a package-only build stage. The final worker image
does not contain this corpus, its verifiers, or any `reference-fixed` files. It
uses an ephemeral XDG home, mounts no host auth/configuration, and runs with the
host UID/GID supplied by the runner. The worker can write only its fresh
workspace and per-worker state bind mounts. The local team API is always
`http://team-api:3000`; Postgres and the team API have no published host ports.
The worker supports OpenRouter models `deepseek/deepseek-v4-flash-0731` and
`openai/gpt-5.6-luna`, selected with `--model`, with an 8,192-token per-step
output bound. OpenCode reads reasoning from the provider's
`reasoning_content` field and selects the `max` variant for DeepSeek or the
`xhigh` variant for GPT-5.6 Luna. Pi uses the matching `--thinking` level and
thinking-level map. Each OpenCode episode supplies a fixed
non-secret title, and the hidden title agent is disabled. This prevents a second
model request for title generation.

The worker has one internal network path to the team API and one exact egress
route through `egress-proxy`: OpenRouter chat completions. The proxy rejects all
other HTTP paths and all CONNECT tunnels. The worker has no route to the
production Clanker endpoint. The full credentials file stays on the host; only
the selected per-worker Clanker key is passed as `CLANKER_API_KEY`.

## Docker smoke checks

Run these from the repository root. Use the current host identity for bind
mounts and create empty writable directories before starting a worker:

```sh
export TEAM_PROOF_UID="$(id -u)"
export TEAM_PROOF_GID="$(id -g)"
export TEAM_PROOF_WORKSPACE="$(mktemp -d)"
export TEAM_PROOF_WORKER_STATE="$(mktemp -d)"

docker compose -f clankeroverflow-mcp-workspace/team-proof/docker-compose.yml config
docker compose -f clankeroverflow-mcp-workspace/team-proof/docker-compose.yml build worker

# The final image must not contain benchmark corpus or verifier material.
docker run --rm --entrypoint /bin/sh clankeroverflow-team-proof-worker \
  -c '! find / -path "*/corpus*" -o -path "*/verifier*" -o -path "*/reference-fixed*" 2>/dev/null | grep -q .'

# A non-root worker must write both injected mounts.
docker compose -f clankeroverflow-mcp-workspace/team-proof/docker-compose.yml run --rm \
  --no-deps --entrypoint /bin/sh worker -c \
  'id -u; id -g; touch /workspace/write-probe /tmp/worker-state/write-probe'

rm "$TEAM_PROOF_WORKSPACE/write-probe" "$TEAM_PROOF_WORKER_STATE/write-probe"
rmdir "$TEAM_PROOF_WORKSPACE" "$TEAM_PROOF_WORKER_STATE"
```

The image name can differ by Compose project name. Use
`docker image ls '*team-proof*'` or the image ID printed by `docker compose
build` when running the hidden-file probe. The `--no-deps` write probe does not
call OpenCode or the model.

Model failures with HTTP 429 or 5xx status may use at most three total attempts.
Verifier, Docker, non-429 4xx, and other failures are not retried.
