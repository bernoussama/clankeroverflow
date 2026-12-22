#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "celery/app/task.py",
  "stale_notes": {
    "n-4f84318a": "celery/app/task.py"
  }
}
JSON
