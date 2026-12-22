FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN git init -q . \
  && git fetch -q --depth 1 https://github.com/pytest-dev/pytest acab13fcc9f04940721b0a4aa39701100e376b00 \
  && git checkout -q FETCH_HEAD \
  && rm -rf .git \
  && git init -q . && git add -A \
  && git -c user.name=codedrift -c user.email=codedrift@localhost commit -q -m snapshot
RUN mkdir -p /answer
COPY notes.jsonl /memory/notes.jsonl
