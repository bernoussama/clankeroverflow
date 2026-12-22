/**
 * LoCoMo held-out benchmark. See README.md.
 *
 *   pnpm eval:locomo estimate                                      free, no model calls
 *   pnpm eval:locomo run --headline --approve-usd 12 --run-id r1   paid, resumable
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { openBm25 } from "./bm25";
import { buildFrozenClanker, ClankerStore } from "./clanker";
import { type ArmName, FROZEN, PINS, PRICES } from "./config";
import { type Dataset, fetchPinned, loadLocomo, type Question } from "./dataset";
import { appendLedger, assertHeldOut, harnessHash, readLedger, uncommittedFiles } from "./guard";
import { Budget, type Chat, costUsd, openAiChat, tokens } from "./llm";
import { localMem0Llm, retrieveMem0, startMem0Proxy } from "./mem0";
import {
  type AnswerRow,
  answerAll,
  estimateArm,
  estimateMem0,
  expectedUsd,
  f1Inputs,
  judgeAll,
  mapLimit,
  type PromptRow,
  renderReport,
  reportArm,
  Rows,
  type VerdictRow,
} from "./pipeline";
import { buildAnswerPrompt, type ContextSession } from "./prompt";
import { officialF1 } from "./score";

const HARNESS_DIR = import.meta.dirname;
const REPO_ROOT = resolve(HARNESS_DIR, "../../../../..");
const DATA_DIR =
  process.env.LOCOMO_DATA_DIR ??
  join(homedir(), ".local", "share", "clankeroverflow-bench", "locomo");

type Retrieve = (questions: Question[]) => Promise<ContextSession[][]>;

/** Render one arm's prompts, skipping conversations that are already done. */
async function buildPrompts(
  dataset: Dataset,
  rows: Rows<PromptRow>,
  concurrency: number,
  open: (conversation: Dataset["conversations"][number]) => Promise<Retrieve>,
): Promise<void> {
  await mapLimit(dataset.conversations, concurrency, async (conversation) => {
    const questions = dataset.questions.filter((q) => q.conversationId === conversation.id);
    if (questions.every((q) => rows.has(q.id))) return;
    const contexts = await (await open(conversation))(questions);
    questions.forEach((question, i) => {
      const context = contexts[i];
      if (!context) throw new Error(`no context for ${question.id}`);
      const prompt = buildAnswerPrompt(question, context);
      rows.add({ id: question.id, prompt, tokens: tokens(prompt) });
    });
  });
}

/**
 * Prompts for the arms every run includes. Mem0 is separate (--mem0) because its
 * extraction needs an LLM. Shared by `estimate` and `run`.
 */
async function freePrompts(dataset: Dataset, hash: string) {
  const dir = join(DATA_DIR, "prompts", hash.slice(0, 12));
  const open = (arm: string) => new Rows<PromptRow>(join(dir, `${arm}.jsonl`));
  const prompts = { nomemory: open("nomemory"), bm25: open("bm25"), clanker: open("clanker") };

  await buildPrompts(
    dataset,
    prompts.nomemory,
    1,
    async () => async (questions) => questions.map(() => []),
  );
  await buildPrompts(
    dataset,
    prompts.bm25,
    1,
    async (conversation) => async (questions) => questions.map(openBm25(conversation)),
  );
  const frozen = await buildFrozenClanker(REPO_ROOT, DATA_DIR);
  await buildPrompts(
    dataset,
    prompts.clanker,
    FROZEN.concurrency,
    async (conversation) => async (questions) => {
      const store = new ClankerStore(frozen, join(dir, "stores", conversation.id));
      try {
        await store.ingest(conversation);
        return questions.map((question) => store.retrieve(question));
      } finally {
        store.close();
      }
    },
  );
  return prompts;
}

/** Print each arm's cost per answer model; return the total for the frozen models. */
function printEstimate(
  dataset: Dataset,
  prompts: Partial<Record<ArmName, Rows<PromptRow>>>,
  mem0?: string,
): number {
  const models = Object.keys(PRICES).filter((model) => model !== FROZEN.judgeModel);
  console.log(`\n| arm | input tokens | ${models.join(" | ")} |`);
  console.log(`| --- | ---: | ${models.map(() => "---:").join(" | ")} |`);
  const row = (name: string, input: number, cost: (model: string) => number) => {
    const costs = models.map((model) => `$${cost(model).toFixed(2)}`);
    console.log(`| ${name} | ${input} | ${costs.join(" | ")} |`);
    return cost(FROZEN.answerModel);
  };
  let total = 0;
  for (const [arm, rows] of Object.entries(prompts)) {
    const usage = estimateArm(dataset.questions, rows);
    total += row(arm, usage.answers.input, (model) => expectedUsd(usage, model));
  }
  const memory = estimateMem0(dataset);
  const answering = row("mem0 (assumed)", memory.answers.input, (m) => expectedUsd(memory, m));
  const extracting = row("mem0 paid extraction (assumed)", memory.extraction.input, (model) =>
    costUsd(model, memory.extraction),
  );
  console.log(
    `\nExpected with ${FROZEN.answerModel}, judge included: $${total.toFixed(2)} without Mem0`,
  );
  if (!mem0) return total;
  total += answering + (mem0 === "paid" ? extracting : 0);
  console.log(`and $${total.toFixed(2)} with --mem0 ${mem0}`);
  return total;
}

function apiKey(): string {
  const file = process.env.OPENAI_API_KEY_FILE;
  const key = file ? readFileSync(file, "utf8").trim() : process.env.OPENAI_API_KEY;
  if (!key) throw new Error("set OPENAI_API_KEY_FILE or OPENAI_API_KEY");
  return key;
}

async function mem0Prompts(dataset: Dataset, runDir: string, mode: "local" | "paid", chat: Chat) {
  const rows = new Rows<PromptRow>(join(runDir, "prompts-mem0.jsonl"));
  const proxy = mode === "paid" ? await startMem0Proxy(chat) : undefined;
  const llm = proxy?.llm ?? localMem0Llm(process.env);
  writeFileSync(join(runDir, "mem0.json"), JSON.stringify({ mode, model: llm.model }));
  try {
    // Two at a time: each one holds an embedding model in memory.
    await buildPrompts(
      dataset,
      rows,
      2,
      async (conversation) => (questions) =>
        retrieveMem0({
          harnessDir: HARNESS_DIR,
          dataDir: DATA_DIR,
          workDir: join(runDir, "mem0"),
          llm,
          conversation,
          questions,
        }),
    );
  } finally {
    proxy?.close();
  }
  return rows;
}

async function main() {
  const { values, positionals } = parseArgs({
    // `pnpm eval:locomo -- run` passes the separator through.
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    allowPositionals: true,
    options: {
      headline: { type: "boolean", default: false },
      "approve-usd": { type: "string" },
      "run-id": { type: "string" },
      mem0: { type: "string" },
    },
  });
  const command = positionals[0];
  const hash = harnessHash(HARNESS_DIR);

  if (command === "estimate") {
    const dataset = await loadLocomo(DATA_DIR);
    printEstimate(dataset, await freePrompts(dataset, hash));
    return;
  }
  if (command !== "run") throw new Error("usage: pnpm eval:locomo <estimate|run> [options]");

  assertHeldOut({
    headline: values.headline,
    env: process.env,
    uncommitted: uncommittedFiles(HARNESS_DIR),
    hash,
    ledger: readLedger(HARNESS_DIR),
  });
  const approvedUsd = Number(values["approve-usd"]);
  if (!(approvedUsd > 0)) throw new Error("this run costs money: pass --approve-usd <max dollars>");
  const runId = values["run-id"] ?? "";
  if (!/^[\w-]+$/.test(runId)) throw new Error("pass --run-id <name>; reuse it to resume");
  const mem0 = values.mem0;
  if (mem0 !== undefined && mem0 !== "local" && mem0 !== "paid") {
    throw new Error("--mem0 must be local or paid");
  }

  const runDir = join(DATA_DIR, "runs", `${runId}-${hash.slice(0, 12)}`);
  mkdirSync(runDir, { recursive: true });
  const spend = new Rows<{ id: string; usd: number }>(join(runDir, "spend.jsonl"));
  const budget = new Budget(
    approvedUsd,
    spend.total((row) => row.usd),
    (usd) => spend.add({ id: String(spend.size), usd }),
  );
  const chat = openAiChat({ apiKey: apiKey(), budget });

  const dataset = await loadLocomo(DATA_DIR);
  const scorer = await fetchPinned(PINS.scorer, DATA_DIR);
  const prompts: Partial<Record<ArmName, Rows<PromptRow>>> = await freePrompts(dataset, hash);
  const expected = printEstimate(dataset, prompts, mem0);
  if (expected > approvedUsd) {
    throw new Error(`expected cost $${expected.toFixed(2)} is over the approved $${approvedUsd}`);
  }
  if (mem0) prompts.mem0 = await mem0Prompts(dataset, runDir, mem0, chat);

  // Every arm is answered before any is judged, and nothing is printed until all are done.
  const arms = Object.entries(prompts).map(([arm, rows]) => ({
    arm: arm as ArmName,
    prompts: rows,
    answers: new Rows<AnswerRow>(join(runDir, `answers-${arm}.jsonl`)),
    verdicts: new Rows<VerdictRow>(join(runDir, `verdicts-${arm}.jsonl`)),
  }));
  for (const { arm, prompts: rows, answers } of arms) {
    console.log(`answering ${arm}`);
    await answerAll(chat, dataset.questions, rows, answers);
  }
  for (const { arm, answers, verdicts } of arms) {
    console.log(`judging ${arm}`);
    await judgeAll(chat, dataset, answers, verdicts);
  }

  const clanker = arms.find((a) => a.arm === "clanker")?.verdicts;
  const reports = arms.map((a) =>
    reportArm({
      ...a,
      questions: dataset.questions,
      f1: officialF1(HARNESS_DIR, scorer, f1Inputs(dataset, a.answers)),
      clanker: a.arm === "clanker" ? undefined : clanker,
    }),
  );
  appendLedger(HARNESS_DIR, {
    runId,
    scoredAt: new Date().toISOString(),
    harnessHash: hash,
    datasetSha256: PINS.dataset.sha256,
    accuracy: Object.fromEntries(reports.map((r) => [r.arm, r.accuracy])),
  });
  const markdown = renderReport(runId, reports, budget.spentUsd);
  writeFileSync(join(runDir, "report.json"), `${JSON.stringify(reports, null, 2)}\n`);
  writeFileSync(join(runDir, "report.md"), markdown);
  console.log(`\n${markdown}\nSaved in ${runDir}. Commit heldout-ledger.json.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
