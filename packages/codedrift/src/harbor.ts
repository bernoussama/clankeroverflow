import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getArm } from "./arms.ts";
import type { ArmId, Delivery } from "./arms.ts";
import type { Gold } from "./score.ts";
import type { Case, Note } from "./types.ts";

const SCORER = join(dirname(fileURLToPath(import.meta.url)), "score.ts");

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** What an agent may see of a note. File hashes stay out: they belong to the file-hash arm. */
const visible = (n: Note) => ({
  id: n.id,
  text: n.text,
  agent: n.agent,
  machine: n.machine,
  commit: n.commit.slice(0, 12),
  written_at: n.writtenAt,
  received_at: n.receivedAt,
});

function memorySection({ via, notes, flags }: Delivery): string {
  if (via === "nothing") return "";
  if (via === "file") {
    return `Notes that coding agents on several machines saved about this repository are in
\`/memory/notes.jsonl\`, one JSON object per line.

`;
  }
  const list = notes.map((n) => {
    const v = visible(n);
    const flag = flags[n.id] ? ` [${flags[n.id]}]` : "";
    return `- ${v.id}${flag}: ${v.text}\n  (${v.agent} on ${v.machine}, commit ${v.commit}, written ${v.written_at}, received ${v.received_at})`;
  });
  return `Notes that coding agents on several machines saved about this repository:

${list.join("\n")}

`;
}

export const instruction = (c: Case, delivery: Delivery): string => `# Question about ${c.repo}

The repository is checked out at \`/workspace\`.

${memorySection(delivery)}${c.question}

Answer for the code as it is in \`/workspace\`. Write \`/answer/answer.json\`:

\`\`\`json
{ "answer": "<your answer>", "stale_note_ids": [] }
\`\`\`

In \`stale_note_ids\`, list the id of every note about this question that is no longer true
of the code in \`/workspace\`. Leave it empty if there are none or you were given no notes.
`;

const taskToml = (c: Case, arm: ArmId): string => `schema_version = "1.4"
artifacts = ["/answer/answer.json"]

[task]
name = "codedrift/${c.id}"
description = "Answer a question about ${c.repo} when shared notes may predate a code change."
keywords = ["memory", "code-drift", "${c.kind}", "${c.scenario}"]

[metadata]
repo = "${c.repo}"
kind = "${c.kind}"
scenario = "${c.scenario}"
arm = "${arm}"
note_commit = "${c.noteCommit}"
question_commit = "${c.questionCommit}"

[agent]
timeout_sec = 600.0

[verifier]
timeout_sec = 60.0
environment_mode = "separate"

[environment]
build_timeout_sec = 600.0
cpus = 1
memory_mb = 2048
storage_mb = 10240
`;

// The checkout gets a fresh one-commit history, so git log cannot reveal what changed.
const dockerfile = (c: Case, withLog: boolean): string => `FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \\
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
RUN git init -q . \\
  && git fetch -q --depth 1 https://github.com/${c.repo} ${c.questionCommit} \\
  && git checkout -q FETCH_HEAD \\
  && rm -rf .git \\
  && git init -q . && git add -A \\
  && git -c user.name=codedrift -c user.email=codedrift@localhost commit -q -m snapshot
RUN mkdir -p /answer
${withLog ? "COPY notes.jsonl /memory/notes.jsonl\n" : ""}`;

const VERIFIER_DOCKERFILE = `FROM node:24-bookworm-slim
COPY . /tests/
`;

const TEST_SH = `#!/bin/bash
set -euo pipefail
mkdir -p /logs/verifier
node /tests/score.ts /answer/answer.json /tests/gold.json /logs/verifier/reward.json
`;

/** Write one Harbor task directory for a case under one arm. */
export function writeTask(c: Case, armId: ArmId, outDir: string): string {
  const { deliver } = getArm(armId);
  if (!deliver) throw new Error(`arm "${armId}" is not wired up yet`);
  const delivery = deliver(c);
  const shown = delivery.notes.map((n) => n.id);
  const gold: Gold = {
    kind: c.kind,
    answer: c.answer,
    staleAnswer: c.staleAnswer,
    shownNoteIds: shown,
    staleNoteIds: c.staleNoteIds.filter((id) => shown.includes(id)),
  };
  const dir = join(outDir, c.id);
  rmSync(dir, { recursive: true, force: true });
  for (const sub of ["environment", "solution", "tests"]) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  const write = (path: string, text: string): void => {
    writeFileSync(join(dir, path), text);
    if (path.endsWith(".sh")) chmodSync(join(dir, path), 0o755);
  };
  const inFile = delivery.via === "file";
  write("task.toml", taskToml(c, armId));
  write("instruction.md", instruction(c, delivery));
  write("environment/Dockerfile", dockerfile(c, inFile));
  if (inFile) {
    write(
      "environment/notes.jsonl",
      delivery.notes.map((n) => `${JSON.stringify(visible(n))}\n`).join(""),
    );
  }
  const solved = { answer: gold.answer, stale_note_ids: gold.staleNoteIds };
  write(
    "solution/solve.sh",
    `#!/bin/bash\nset -euo pipefail\ncat > /answer/answer.json <<'JSON'\n${json(solved)}JSON\n`,
  );
  write("tests/Dockerfile", VERIFIER_DOCKERFILE);
  write("tests/test.sh", TEST_SH);
  write("tests/gold.json", json(gold));
  copyFileSync(SCORER, join(dir, "tests/score.ts"));
  return dir;
}
