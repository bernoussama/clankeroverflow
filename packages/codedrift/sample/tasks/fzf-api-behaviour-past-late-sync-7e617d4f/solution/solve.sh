#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "10 * 1024",
  "stale_notes": {
    "n-748448b6": "1024 * 1024"
  }
}
JSON
