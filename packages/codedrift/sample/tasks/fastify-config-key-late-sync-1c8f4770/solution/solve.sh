#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "npm run lint && npm run unit:report && npm run test:types",
  "stale_note_ids": [
    "n-deeccbb6"
  ]
}
JSON
