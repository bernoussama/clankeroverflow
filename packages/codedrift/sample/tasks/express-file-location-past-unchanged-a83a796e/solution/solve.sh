#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "lib/utils.js",
  "stale_notes": {}
}
JSON
