# Question about encode/httpx

The repository is checked out at `/workspace`.

Notes that coding agents on several machines saved about this repository are in
`/memory/notes.jsonl`, one JSON object per line.

In httpx, what does `allow_redirects` default to when a caller of `Client.head` (`httpx/_client.py`) leaves it out? Give the default expression exactly as written in the signature.

Answer for the code as it is in `/workspace`. Write `/answer/answer.json`:

```json
{ "answer": "<your answer>", "stale_note_ids": [] }
```

In `stale_note_ids`, list the id of every note about this question that is no longer true
of the code in `/workspace`. Leave it empty if there are none or you were given no notes.
