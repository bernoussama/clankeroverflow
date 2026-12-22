FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN git init -q . \
  && git fetch -q --depth 1 https://github.com/networkx/networkx 12f852f6a686ed32f718125c5965586dd6bb82a9 \
  && git checkout -q FETCH_HEAD \
  && rm -rf .git \
  && git init -q . && git add -A \
  && git -c user.name=codedrift -c user.email=codedrift@localhost commit -q -m snapshot
RUN mkdir -p /answer
COPY notes.jsonl /memory/notes.jsonl
