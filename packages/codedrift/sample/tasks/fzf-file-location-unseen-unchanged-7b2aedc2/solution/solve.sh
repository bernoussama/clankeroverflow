#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "src/tui/tui.go",
  "stale_notes": {}
}
JSON
