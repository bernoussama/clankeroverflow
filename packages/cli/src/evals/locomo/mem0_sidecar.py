"""Run Mem0 open-source on one conversation: add every session, then search every question.

stdin:  {"dir", "llm": {"baseUrl", "model"}, "topK", "sessions": [{"date", "messages"}], "queries": [str]}
stdout: {"results": [[{"id", "date", "text"}]], "memories": int, "emptySessions": int}
"""

import contextlib
import json
import sys
from urllib.parse import urlparse

job = json.load(sys.stdin)
# The key never comes here: a paid run goes through the runner's own capped proxy.
if urlparse(job["llm"]["baseUrl"]).hostname not in ("127.0.0.1", "localhost", "::1"):
    sys.exit("Mem0 may only talk to a loopback LLM endpoint")

# Mem0 OSS rejects `timestamp` ("platform-only") and tells the extractor that today is the
# observation date, which would misdate every "yesterday". This gives it the real dates.
DATES = (
    "Each message starts with the date and time it was sent, in brackets. Resolve relative dates "
    "against that date, never against the Observation Date or Current Date, and keep the resolved "
    "date in the memory text."
)

with contextlib.redirect_stdout(sys.stderr):
    from mem0 import Memory

    memory = Memory.from_config(
        {
            "llm": {
                "provider": "openai",
                "config": {
                    "model": job["llm"]["model"],
                    "openai_base_url": job["llm"]["baseUrl"],
                    "api_key": "unused",
                    "temperature": 0,
                    "max_tokens": 8000,
                },
            },
            "embedder": {
                "provider": "fastembed",
                "config": {"model": "BAAI/bge-small-en-v1.5", "embedding_dims": 384},
            },
            "vector_store": {
                "provider": "qdrant",
                "config": {"path": f"{job['dir']}/qdrant", "embedding_model_dims": 384},
            },
            "history_db_path": f"{job['dir']}/history.db",
        }
    )
    user = {"user_id": "locomo"}
    total = empty = 0
    for session in job["sessions"]:
        messages = [
            {"role": m["role"], "content": f"[{session['date']}] {m['text']}"}
            for m in session["messages"]
        ]
        added = memory.add(messages, metadata={"date": session["date"]}, prompt=DATES, **user)
        total += len(added["results"])
        empty += not added["results"]
    results = [
        [
            {"id": hit["id"], "date": hit["metadata"]["date"], "text": hit["memory"]}
            for hit in memory.search(query, filters=user, top_k=job["topK"])["results"]
        ]
        for query in job["queries"]
    ]

json.dump({"results": results, "memories": total, "emptySessions": empty}, sys.stdout)
