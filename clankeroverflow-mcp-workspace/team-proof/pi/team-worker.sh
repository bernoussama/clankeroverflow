#!/bin/sh
set -eu

mkdir -p "${HOME}/.pi/agent/extensions" "${HOME}/.pi/agent/skills" "${XDG_CACHE_HOME}"

cat > "${HOME}/.pi/agent/models.json" <<EOF
{
  "providers": {
    "openrouter": {
      "baseUrl": "http://egress-proxy:3128/openrouter",
      "apiKey": "benchmark-egress-proxy",
      "api": "openai-completions",
      "models": [
        {
          "id": "deepseek/deepseek-v4-flash-0731",
          "name": "DeepSeek V4 Flash 0731",
          "reasoning": true,
          "input": ["text"],
          "contextWindow": 1048576,
          "maxTokens": 8192,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "thinkingLevelMap": { "max": "max" }
        },
        {
          "id": "openai/gpt-5.6-luna",
          "name": "OpenAI GPT-5.6 Luna",
          "reasoning": true,
          "input": ["text"],
          "contextWindow": 1048576,
          "maxTokens": 8192,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
          "thinkingLevelMap": { "xhigh": "xhigh" }
        }
      ]
    }
  }
}
EOF

install_skill() {
  mkdir -p "${HOME}/.pi/agent/skills/clankeroverflow-mcp"
  cp /opt/clankeroverflow-cli/skills/clankeroverflow-mcp/SKILL.md \
    "${HOME}/.pi/agent/skills/clankeroverflow-mcp/SKILL.md"
}

install_extension() {
  cp /opt/team-proof-pi/team-proof-extension.ts "${HOME}/.pi/agent/extensions/team-proof-extension.ts"
  cp /opt/team-proof-pi/team-proof-gate.mjs "${HOME}/.pi/agent/extensions/team-proof-gate.mjs"
  cp /opt/team-proof-pi/team_proof_search.mjs "${HOME}/.pi/agent/extensions/team_proof_search.mjs"
  cp /opt/team-proof-pi/team_proof_memory_candidate.mjs "${HOME}/.pi/agent/extensions/team_proof_memory_candidate.mjs"
}

case "${TEAM_PROOF_CONDITION:-no_memory}" in
  no_memory)
    ;;
  isolated_memory)
    install_skill
    install_extension
    ;;
  shared_memory)
    install_skill
    install_extension
    test "${CLANKER_SERVER_URL:-}" = "http://team-api:3000" || {
      echo "shared_memory requires CLANKER_SERVER_URL=http://team-api:3000" >&2
      exit 64
    }
    test -n "${CLANKER_API_KEY:-}" || {
      echo "shared_memory requires a per-worker CLANKER_API_KEY" >&2
      exit 64
    }
    ;;
  *)
    echo "unknown benchmark condition" >&2
    exit 64
    ;;
esac

unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
exec pi "$@"
