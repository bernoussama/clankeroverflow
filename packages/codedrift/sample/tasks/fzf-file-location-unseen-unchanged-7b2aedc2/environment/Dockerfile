FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN mkdir -p /answer
COPY notes.jsonl /memory/notes.jsonl
