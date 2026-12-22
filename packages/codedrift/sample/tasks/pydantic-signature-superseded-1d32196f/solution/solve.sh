#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "tp",
  "stale_note_ids": [
    "n-1ef588ac"
  ]
}
JSON
