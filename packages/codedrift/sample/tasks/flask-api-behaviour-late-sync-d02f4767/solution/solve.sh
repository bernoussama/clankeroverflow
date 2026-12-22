#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "303",
  "stale_note_ids": [
    "n-6b7b6d9b"
  ]
}
JSON
