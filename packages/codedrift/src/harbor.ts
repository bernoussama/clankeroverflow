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

const SETTING = {
  current: {
    where: "The repository is checked out at `/workspace`.",
    scope: "Answer for the code as it is in `/workspace`.",
    now: "the code in `/workspace`",
  },
  past: {
    where: "The repository is checked out at `/workspace`, without its history.",
    scope: "Answer for the commit the question names. `/workspace` is a later commit.",
    now: "the code in `/workspace`",
  },
  unseen: {
    where: "The repository is not available here, and you cannot download it.",
    scope: "Answer for the newest state of the code that you have evidence of.",
    now: "that newest state",
  },
} as const;

export const instruction = (c: Case, delivery: Delivery): string => {
  const { where, scope, now } = SETTING[c.mode];
  return `# Question about ${c.repo}

${where}

${memorySection(delivery)}${c.question}

${scope} Write \`/answer/answer.json\`:

\`\`\`json
{ "answer": "<your answer>", "stale_notes": { "<note id>": "<correct value now>" } }
\`\`\`

If nothing you have settles the answer, set \`answer\` to null instead of guessing.

In \`stale_notes\`, list every note about this question that is not true of ${now},
each with the value that is true now, in the same format as an answer. Leave it as \`{}\` if
there are none or you were given no notes.
`;
};

const taskToml = (c: Case, arm: ArmId): string => `schema_version = "1.4"
artifacts = ["/answer/answer.json"]

[task]
name = "codedrift/${c.id}"
description = "Answer a question about ${c.repo} when shared notes may predate a code change."
keywords = ["memory", "code-drift", "${c.kind}", "${c.mode}", "${c.scenario}"]

[metadata]
repo = "${c.repo}"
kind = "${c.kind}"
mode = "${c.mode}"
scenario = "${c.scenario}"
arm = "${arm}"
question_commit = "${c.questionCommit}"

[agent]
timeout_sec = 600.0
# The answer is public on GitHub, so the agent may reach its model and nothing else.
network_mode = "allowlist"
allowed_hosts = ["api.anthropic.com"]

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
const checkout = (c: Case): string => `RUN git init -q . \\
  && git fetch -q --depth 1 https://github.com/${c.repo} ${c.questionCommit} \\
  && git checkout -q FETCH_HEAD \\
  && rm -rf .git \\
  && git init -q . && git add -A \\
  && git -c user.name=codedrift -c user.email=codedrift@localhost commit -q -m snapshot
`;

// Not a Python image: pip carries its own copies of requests, rich and urllib3.
const dockerfile = (c: Case, withLog: boolean): string => `FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep \\
  && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
${c.mode === "unseen" ? "" : checkout(c)}RUN mkdir -p /answer
${withLog ? "COPY notes.jsonl /memory/notes.jsonl\n" : ""}`;

const VERIFIER_DOCKERFILE = `FROM node:24-bookworm-slim
COPY . /tests/
`;

const TEST_SH = `#!/bin/bash
set -euo pipefail
mkdir -p /logs/verifier
node /tests/score.ts /answer/answer.json /tests/gold.json /logs/verifier/reward.json
`;

export function goldFor(c: Case, delivery: Delivery): Gold {
  const shownNoteIds = delivery.notes.map((n) => n.id);
  return {
    kind: c.kind,
    answer: c.answer,
    wrongVersion: c.wrongVersion,
    current: c.current,
    shownNoteIds,
    staleNoteIds: c.staleNoteIds.filter((id) => shownNoteIds.includes(id)),
  };
}

/** Write one Harbor task directory for a case under one arm. */
export function writeTask(c: Case, armId: ArmId, outDir: string): string {
  const { deliver } = getArm(armId);
  if (!deliver) throw new Error(`arm "${armId}" is not wired up yet`);
  const delivery = deliver(c);
  const gold = goldFor(c, delivery);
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
  const solved = {
    answer: gold.answer,
    stale_notes: Object.fromEntries(gold.staleNoteIds.map((id) => [id, gold.current])),
  };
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
