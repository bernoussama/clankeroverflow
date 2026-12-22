#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "False",
  "stale_notes": {
    "n-45b50795": "False"
  }
}
JSON
