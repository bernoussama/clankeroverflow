#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "npm test",
  "stale_note_ids": []
}
JSON
