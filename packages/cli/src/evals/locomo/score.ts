import { spawnSync } from "node:child_process";
import { join } from "node:path";

import type { Category, Question } from "./dataset";

/** The prompt asks for reasoning first and the result after "Answer:"; only the result is scored. */
export function finalAnswer(text: string): string {
  const marker = [...text.matchAll(/^[*#\s]*(?:final )?answer[*\s]*:[*\s]*/gim)].at(-1);
  return (marker && text.slice(marker.index + marker[0].length).trim()) || text.trim();
}

/** The official `get_cat_5_answer`: a bare option letter stands for that option's text. */
export function expandOption(answer: string, options: [string, string]): string {
  const reply = answer.trim().toLowerCase();
  if (reply.length === 1) return reply.includes("a") ? options[0] : options[1];
  if (reply.length === 3) return reply.includes("(a)") ? options[0] : options[1];
  return answer;
}

export type F1Input = { category: Category; answer: string; prediction: string };

/** What the official scorer is given for one question. */
export function toF1Input(question: Question, gold: string, text: string): F1Input {
  const answer = finalAnswer(text);
  return {
    category: question.category,
    answer: gold,
    prediction: question.options ? expandOption(answer, question.options) : answer,
  };
}

/** Stemmed token F1, or the category 5 abstention check, from the authors' own code. */
export function officialF1(harnessDir: string, scorerPath: string, input: F1Input[]): number[] {
  const packages = ["nltk==3.10.4", "regex==2026.12.19", "numpy==2.5.5"];
  const result = spawnSync(
    "uv",
    [
      "run",
      "--no-project",
      "--isolated",
      ...packages.flatMap((name) => ["--with", name]),
      "python",
      "-I",
      join(harnessDir, "official_f1.py"),
      scorerPath,
    ],
    { input: JSON.stringify(input), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw new Error(`could not start uv: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`official scorer failed: ${result.stderr.slice(-2000)}`);
  const scores = JSON.parse(result.stdout) as number[];
  if (scores.length !== input.length) throw new Error("official scorer returned the wrong count");
  return scores;
}

export const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
