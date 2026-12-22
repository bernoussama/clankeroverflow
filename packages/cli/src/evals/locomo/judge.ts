import { FROZEN } from "./config";
import type { Chat, Usage } from "./llm";

/*
 * Mem0's LLM judge ("J score"), the metric memory vendors report on LoCoMo.
 * Prompt copied verbatim, Apache-2.0, Copyright Mem0:
 * https://github.com/mem0ai/mem0/blob/aae5989e78a6188b3b047c104d960c9ad0927e75/evaluation/metrics/llm_judge.py
 */
const ACCURACY_PROMPT = `
Your task is to label an answer to a question as ’CORRECT’ or ’WRONG’. You will be given the following data:
    (1) a question (posed by one user to another user), 
    (2) a ’gold’ (ground truth) answer, 
    (3) a generated answer
which you will score as CORRECT/WRONG.

The point of the question is to ask about something one user should know about the other user based on their prior conversations.
The gold answer will usually be a concise and short answer that includes the referenced topic, for example:
Question: Do you remember what I got the last time I went to Hawaii?
Gold answer: A shell necklace
The generated answer might be much longer, but you should be generous with your grading - as long as it touches on the same topic as the gold answer, it should be counted as CORRECT. 

For time related questions, the gold answer will be a specific date, month, year, etc. The generated answer might be much longer or use relative time references (like "last Tuesday" or "next month"), but you should be generous with your grading - as long as it refers to the same date or time period as the gold answer, it should be counted as CORRECT. Even if the format differs (e.g., "May 7th" vs "7 May"), consider it CORRECT if it's the same date.

Now it's time for the real question:
Question: {question}
Gold answer: {gold_answer}
Generated answer: {generated_answer}

First, provide a short (one sentence) explanation of your reasoning, then finish with CORRECT or WRONG. 
Do NOT include both CORRECT and WRONG in your response, or it will break the evaluation script.

Just return the label CORRECT or WRONG in a json format with the key as "label".
`;

export type Verdict = { correct: boolean; valid: boolean; usage: Usage };

export function buildJudgePrompt(question: string, gold: string, answer: string): string {
  const values: Record<string, string> = {
    question,
    gold_answer: gold,
    generated_answer: answer,
  };
  // One pass, so braces inside an answer are never treated as placeholders.
  return ACCURACY_PROMPT.replace(
    /\{(question|gold_answer|generated_answer)\}/g,
    (_, key: string) => values[key] ?? "",
  );
}

/** CORRECT only on an explicit label; anything unreadable counts as wrong and is reported. */
export function parseVerdict(text: string): { correct: boolean; valid: boolean } {
  const body = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(text)?.[1] ?? text;
  try {
    const { label } = JSON.parse(body) as { label?: unknown };
    return { correct: label === "CORRECT", valid: label === "CORRECT" || label === "WRONG" };
  } catch {
    return { correct: false, valid: false };
  }
}

export async function judge(
  chat: Chat,
  question: string,
  gold: string,
  answer: string,
): Promise<Verdict> {
  const { text, usage } = await chat({
    model: FROZEN.judgeModel,
    messages: [{ role: "user", content: buildJudgePrompt(question, gold, answer) }],
    maxTokens: 300,
    temperature: 0,
    json: true,
  });
  return { ...parseVerdict(text), usage };
}
