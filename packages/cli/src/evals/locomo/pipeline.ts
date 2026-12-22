import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { type ArmName, FROZEN } from "./config";
import { CATEGORY_NAMES, type Category, type Dataset, type Question } from "./dataset";
import { judge, buildJudgePrompt } from "./judge";
import { type Chat, costUsd, tokens, type Usage } from "./llm";
import { finalAnswer, mean, toF1Input, type F1Input } from "./score";

export type PromptRow = { id: string; prompt: string; tokens: number };
export type AnswerRow = { id: string; text: string; model: string; finishReason: string };
export type VerdictRow = { id: string; correct: boolean; valid: boolean };

/** Append-only results keyed by question id, so a stopped run resumes where it was. */
export class Rows<T extends { id: string }> {
  private readonly rows = new Map<string, T>();

  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) return;
    // Every complete row ends in a newline; a crash can only cut the last one short.
    const complete = readFileSync(path, "utf8").split("\n").slice(0, -1);
    for (const line of complete) {
      const row = JSON.parse(line) as T;
      this.rows.set(row.id, row);
    }
    writeFileSync(path, complete.map((line) => `${line}\n`).join(""));
  }

  add(row: T): void {
    appendFileSync(this.path, `${JSON.stringify(row)}\n`);
    this.rows.set(row.id, row);
  }

  get size(): number {
    return this.rows.size;
  }

  has(id: string): boolean {
    return this.rows.has(id);
  }

  total(value: (row: T) => number): number {
    return [...this.rows.values()].reduce((sum, row) => sum + value(row), 0);
  }

  get(id: string): T {
    const row = this.rows.get(id);
    if (!row) throw new Error(`${this.path} has no row for ${id}`);
    return row;
  }
}

/** Run `work` over items with a fixed number in flight; the first error stops new work. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failure) {
        const item = queue.shift();
        if (item === undefined) return;
        try {
          await work(item);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure) throw failure.error;
}

export async function answerAll(
  chat: Chat,
  questions: Question[],
  prompts: Rows<PromptRow>,
  answers: Rows<AnswerRow>,
): Promise<void> {
  const todo = questions.filter((q) => !answers.has(q.id));
  await mapLimit(todo, FROZEN.concurrency, async (question) => {
    const reply = await chat({
      model: FROZEN.answerModel,
      messages: [{ role: "user", content: prompts.get(question.id).prompt }],
      maxTokens: FROZEN.answerMaxTokens,
      temperature: FROZEN.temperature,
    });
    answers.add({
      id: question.id,
      text: reply.text,
      model: reply.model,
      finishReason: reply.finishReason,
    });
  });
}

/** Mem0's judge skips the adversarial category, whose score is a string check. */
export const isJudged = (question: Question) => question.category !== 5;

export async function judgeAll(
  chat: Chat,
  dataset: Dataset,
  answers: Rows<AnswerRow>,
  verdicts: Rows<VerdictRow>,
): Promise<void> {
  const todo = dataset.questions.filter((q) => isJudged(q) && !verdicts.has(q.id));
  await mapLimit(todo, FROZEN.concurrency, async (question) => {
    const gold = dataset.gold.get(question.id) ?? "";
    const verdict = await judge(
      chat,
      question.text,
      gold,
      finalAnswer(answers.get(question.id).text),
    );
    verdicts.add({ id: question.id, correct: verdict.correct, valid: verdict.valid });
  });
}

export function f1Inputs(dataset: Dataset, answers: Rows<AnswerRow>): F1Input[] {
  return dataset.questions.map((q) =>
    toF1Input(q, dataset.gold.get(q.id) ?? "", answers.get(q.id).text),
  );
}

export type ArmReport = {
  arm: ArmName;
  /** Headline: judge accuracy over categories 1-4. */
  accuracy: number;
  accuracyByCategory: Partial<Record<Category, number>>;
  /** Official metric over all five categories, and per category. */
  f1: number;
  f1ByCategory: Partial<Record<Category, number>>;
  meanPromptTokens: number;
  truncatedAnswers: number;
  invalidVerdicts: number;
  /** Questions only ClankerOverflow, or only this arm, got right. */
  versusClanker?: { onlyClanker: number; onlyThis: number };
};

export function reportArm(input: {
  arm: ArmName;
  questions: Question[];
  prompts: Rows<PromptRow>;
  answers: Rows<AnswerRow>;
  verdicts: Rows<VerdictRow>;
  f1: number[];
  clanker?: Rows<VerdictRow>;
}): ArmReport {
  const { questions, verdicts, f1 } = input;
  const judged = questions.filter(isJudged);
  const correct = (q: Question) => Number(verdicts.get(q.id).correct);
  const categories = [...new Set(questions.map((q) => q.category))].sort();
  const report: ArmReport = {
    arm: input.arm,
    accuracy: mean(judged.map(correct)),
    accuracyByCategory: Object.fromEntries(
      categories
        .filter((c) => c !== 5)
        .map((c) => [c, mean(judged.filter((q) => q.category === c).map(correct))]),
    ),
    f1: mean(f1),
    f1ByCategory: Object.fromEntries(
      categories.map((c) => [c, mean(f1.filter((_, i) => questions[i]?.category === c))]),
    ),
    meanPromptTokens: mean(questions.map((q) => input.prompts.get(q.id).tokens)),
    truncatedAnswers: questions.filter((q) => input.answers.get(q.id).finishReason === "length")
      .length,
    invalidVerdicts: judged.filter((q) => !verdicts.get(q.id).valid).length,
  };
  if (input.clanker) {
    const theirs = input.clanker;
    const clankerOnly = judged.filter((q) => theirs.get(q.id).correct && !correct(q));
    const thisOnly = judged.filter((q) => !theirs.get(q.id).correct && correct(q));
    report.versusClanker = { onlyClanker: clankerOnly.length, onlyThis: thisOnly.length };
  }
  return report;
}

const percent = (value: number | undefined) =>
  value === undefined ? "" : `${(value * 100).toFixed(1)}%`;

export function renderReport(runId: string, reports: ArmReport[], spentUsd: number): string {
  const table = (header: string[], rows: string[][]) =>
    [header, header.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
  const names = (categories: Category[]) => categories.map((c) => CATEGORY_NAMES[c]);
  return `# LoCoMo held-out run ${runId}

ClankerOverflow ${FROZEN.clankerCommit.slice(0, 7)}, answers ${FROZEN.answerModel}, judge ${FROZEN.judgeModel}, spent $${spentUsd.toFixed(2)}.

## Judge accuracy (headline, categories 1-4)

${table(
  ["arm", "overall", ...names([1, 2, 3, 4]), "only ClankerOverflow right", "only this arm right"],
  reports.map((r) => [
    r.arm,
    percent(r.accuracy),
    ...([1, 2, 3, 4] as const).map((c) => percent(r.accuracyByCategory[c])),
    String(r.versusClanker?.onlyClanker ?? ""),
    String(r.versusClanker?.onlyThis ?? ""),
  ]),
)}

## Official LoCoMo score (token F1; category 5 is an abstention check)

${table(
  [
    "arm",
    "overall",
    ...names([1, 2, 3, 4, 5]),
    "prompt tokens",
    "cut-off answers",
    "unreadable verdicts",
  ],
  reports.map((r) => [
    r.arm,
    percent(r.f1),
    ...([1, 2, 3, 4, 5] as const).map((c) => percent(r.f1ByCategory[c])),
    r.meanPromptTokens.toFixed(0),
    String(r.truncatedAnswers),
    String(r.invalidVerdicts),
  ]),
)}
`;
}

/** Mean answer length of the LongMemEval fair run (57k tokens over 500 answers). */
const EXPECTED_ANSWER_TOKENS = 115;
/** Assumed sizes: LoCoMo's gold answers are a few words and the judge replies in a line of JSON. */
const EXPECTED_JUDGE_INPUT_EXTRA = 60;
const EXPECTED_JUDGE_OUTPUT = 40;

const judgeUsage = (judged: Question[]): Usage => ({
  input: judged.reduce(
    (n, q) => n + tokens(buildJudgePrompt(q.text, "", "")) + EXPECTED_JUDGE_INPUT_EXTRA,
    0,
  ),
  output: judged.length * EXPECTED_JUDGE_OUTPUT,
});

/** Token totals for one arm. Counts prompt sizes only and never looks at gold answers. */
export function estimateArm(questions: Question[], prompts: Rows<PromptRow>) {
  return {
    answers: {
      input: questions.reduce((n, q) => n + prompts.get(q.id).tokens + 8, 0),
      output: questions.length * EXPECTED_ANSWER_TOKENS,
    },
    judge: judgeUsage(questions.filter(isJudged)),
  };
}

export const expectedUsd = (
  estimate: { answers: Usage; judge: Usage },
  answerModel: string = FROZEN.answerModel,
) => costUsd(answerModel, estimate.answers) + costUsd(FROZEN.judgeModel, estimate.judge);

/** Mem0's extraction prompt around the new messages, measured with mem0ai 2.2.1. */
const MEM0_EXTRACTION_PROMPT = 7700;
/** Assumed: ten earlier messages plus ten known memories, then the memories written per session. */
const MEM0_EXTRACTION_CONTEXT = 1000;
const MEM0_EXTRACTION_OUTPUT = 1000;
/** Assumed: the answer prompt around the context, and one retrieved memory with its date heading. */
const ANSWER_PROMPT = 700;
const MEM0_MEMORY = 85;

/**
 * Mem0's memories do not exist before extraction runs, so unlike the other arms
 * this is an assumption rather than a count. Only paid mode pays for `extraction`.
 */
export function estimateMem0(dataset: Dataset) {
  const sessions = dataset.conversations.flatMap((c) => c.sessions);
  const messages = sessions.flatMap((s) => s.messages);
  return {
    extraction: {
      input:
        sessions.length * (MEM0_EXTRACTION_PROMPT + MEM0_EXTRACTION_CONTEXT) +
        messages.reduce((n, m) => n + tokens(m.text) + 20, 0),
      output: sessions.length * MEM0_EXTRACTION_OUTPUT,
    },
    answers: {
      input: dataset.questions.length * (ANSWER_PROMPT + FROZEN.searchLimit * MEM0_MEMORY),
      output: dataset.questions.length * EXPECTED_ANSWER_TOKENS,
    },
    judge: judgeUsage(dataset.questions.filter(isJudged)),
  };
}
