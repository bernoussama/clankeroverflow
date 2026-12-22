#!/bin/bash
set -euo pipefail
cat > /answer/answer.json <<'JSON'
{
  "answer": "uri, access_key, secret_key, acl, endpoint_url, feed_options",
  "stale_note_ids": [
    "n-ff27891b"
  ]
}
JSON
