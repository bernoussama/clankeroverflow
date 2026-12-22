#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "true",
  "stale_notes": {}
}
JSON
