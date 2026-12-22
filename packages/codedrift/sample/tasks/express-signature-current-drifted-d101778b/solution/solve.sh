#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "str",
  "stale_notes": {
    "n-8063c078": "str"
  }
}
JSON
