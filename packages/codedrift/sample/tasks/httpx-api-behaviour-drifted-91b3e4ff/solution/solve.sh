#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "True",
  "stale_note_ids": [
    "n-ad83fde6"
  ]
}
JSON
