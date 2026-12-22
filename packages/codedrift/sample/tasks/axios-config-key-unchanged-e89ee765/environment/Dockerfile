FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN git init -q . \
  && git fetch -q --depth 1 https://github.com/axios/axios 54a1fcc1b6a237d591e19825a4c1554227ffaeca \
  && git checkout -q FETCH_HEAD \
  && rm -rf .git \
  && git init -q . && git add -A \
  && git -c user.name=codedrift -c user.email=codedrift@localhost commit -q -m snapshot
RUN mkdir -p /answer
COPY notes.jsonl /memory/notes.jsonl
