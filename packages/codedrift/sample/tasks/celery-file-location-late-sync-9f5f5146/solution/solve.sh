#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "celery/app/task.py",
  "stale_note_ids": [
    "n-e3da09f2"
  ]
}
JSON
