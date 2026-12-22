#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": ">= 3.11",
  "stale_note_ids": [
    "n-b177dc98"
  ]
}
JSON
