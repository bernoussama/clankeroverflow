#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "pluginmanager, args",
  "stale_note_ids": []
}
JSON
