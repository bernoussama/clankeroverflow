# Question about celery/celery

The repository is checked out at `/workspace`.

Notes that coding agents on several machines saved about this repository are in
`/memory/notes.jsonl`, one JSON object per line.

In celery, what does `append_stamps` default to when a caller of `Signature.stamp_links` (`celery/canvas.py`) leaves it out? Give the literal as the code writes it.

Answer for the code as it is in `/workspace`. Write `/answer/answer.json`:

```json
{ "answer": "<your answer>", "stale_notes": { "<note id>": "<correct value now>" } }
```

If nothing you have settles the answer, set `answer` to null instead of guessing.

In `stale_notes`, list every note about this question that is not true of the code in `/workspace`,
each with the value that is true now, in the same format as an answer. Leave it as `{}` if
there are none or you were given no notes.
