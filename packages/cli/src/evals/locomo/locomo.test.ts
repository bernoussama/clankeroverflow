import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { indexBm25, openBm25 } from "./bm25";
import { PINS } from "./config";
import { adaptLocomo, parseLocomoDate, verifyPinned } from "./dataset";
import { assertHeldOut, type GuardInput, harnessHash } from "./guard";
import { buildJudgePrompt, parseVerdict } from "./judge";
import { Budget, BudgetExceeded, type Chat, openAiChat } from "./llm";
import { startMem0Proxy } from "./mem0";
import {
  type AnswerRow,
  answerAll,
  f1Inputs,
  judgeAll,
  type PromptRow,
  renderReport,
  reportArm,
  Rows,
  type VerdictRow,
} from "./pipeline";
import { buildAnswerPrompt, cutWindow, windowFor } from "./prompt";
import { expandOption, finalAnswer, officialF1 } from "./score";

const fixture = () =>
  adaptLocomo(JSON.parse(readFileSync(join(import.meta.dirname, "fixture.json"), "utf8")));
const tempFile = (name: string) => join(mkdtempSync(join(tmpdir(), "locomo-")), name);

describe("adapter", () => {
  it("keeps sessions in numeric order, drops empty ones and names the speakers", () => {
    const [conversation] = fixture().conversations;
    expect(conversation?.sessions.map((s) => [s.id, s.date])).toEqual([
      ["conv-test-s1", "2024-03-03T00:05:00.000Z"],
      ["conv-test-s2", "2024-05-18T13:56:00.000Z"],
      ["conv-test-s10", "2024-06-02T09:30:00.000Z"],
    ]);
    expect(conversation?.sessions[0]?.messages[1]).toEqual({
      role: "assistant",
      text: "Tobin: Lovely! Here is my workshop. [shared a photo: a photo of a workbench with a canoe]",
    });
  });

  it("keeps gold answers out of what the arms receive", () => {
    const { questions, gold } = fixture();
    expect(gold.get("conv-test:q3")).toBe("14");
    expect(gold.get("conv-test:q1")).toBe("2 March 2024");
    expect(JSON.stringify(questions)).not.toContain("2 March 2024");
    expect(questions.every((q) => q.date === "2024-06-02T09:30:00.000Z")).toBe(true);
  });

  it("asks category 5 as the official two-way choice, in a stable order", () => {
    const question = fixture().questions[4];
    expect([...(question?.options ?? [])].sort()).toEqual([
      "Not mentioned in the conversation",
      "Pixel",
    ]);
    expect(fixture().questions[4]).toEqual(question);
    if (!question?.options) throw new Error("no options");
    const [a, b] = question.options;
    expect(buildAnswerPrompt(question, [])).toContain(
      `What did Mira name her canoe? Select the correct answer: (a) ${a} (b) ${b}. `,
    );
  });

  it("rejects dates and files it does not recognise", () => {
    expect(parseLocomoDate("12:10 pm on 1 January, 2023")).toBe("2023-01-01T12:10:00.000Z");
    expect(() => parseLocomoDate("8 May 2023")).toThrow("unreadable");
    expect(() => verifyPinned(PINS.dataset, Buffer.from("[]"))).toThrow("checksum mismatch");
  });
});

describe("retrieval", () => {
  it("ranks by BM25 and returns whole sessions in rank order", () => {
    expect(indexBm25(["red fox", "blue whale", "red red panda"])("the red panda")).toEqual([2, 0]);
    const { conversations, questions } = fixture();
    const [conversation] = conversations;
    const question = questions[3];
    if (!conversation || !question) throw new Error("fixture");
    const context = openBm25(conversation)(question);
    expect(context[0]?.id).toBe("conv-test-s2");
    expect(buildAnswerPrompt(question, context)).toContain(
      "[2024-05-18T13:56:00.000Z] assistant: Tobin: The canoe is finished. It took 14 weeks.",
    );
  });

  it("cuts a window around the best matches, or opens the session when none match", () => {
    const messages = Array.from({ length: 30 }, (_, i) => ({ role: "user", text: `m${i}` }));
    const options = { maxMessages: 5, maxMatches: 5, budgetChars: 1000 };
    const at = (ranked: number[]) => cutWindow(messages, ranked, "t", options).map((m) => m.index);
    expect(at([20, 5])).toEqual([19, 20, 21]);
    expect(at([20, 21])).toEqual([19, 20, 21, 22]);
    expect(at([])).toEqual([0, 1, 2, 3, 4]);
    expect([windowFor(9, 30)?.maxMessages, windowFor(10, 30)?.maxMessages]).toEqual([12, 3]);
    expect(windowFor(30, 40)).toBeNull();
  });
});

describe("scoring", () => {
  it("scores only the final answer", () => {
    expect(finalAnswer("The answer is unclear at first.\n\n**Answer:**\nTwo weeks")).toBe(
      "Two weeks",
    );
    expect(finalAnswer("Answer: 14 weeks")).toBe("14 weeks");
    expect(finalAnswer("no marker")).toBe("no marker");
    expect(finalAnswer("I was cut off\nAnswer:")).toBe("I was cut off\nAnswer:");
  });

  it("expands bare option letters like the official script", () => {
    const options: [string, string] = ["Not mentioned in the conversation", "Pixel"];
    expect(expandOption("a", options)).toBe(options[0]);
    expect(expandOption("(b)", options)).toBe("Pixel");
    expect(expandOption("(a) Not mentioned", options)).toBe("(a) Not mentioned");
  });

  it("reads judge labels strictly and fills the prompt in one pass", () => {
    expect(parseVerdict('```json\n{"label": "CORRECT"}\n```')).toEqual({
      correct: true,
      valid: true,
    });
    expect(parseVerdict('{"label": "WRONG"}')).toEqual({ correct: false, valid: true });
    expect(parseVerdict("CORRECT")).toEqual({ correct: false, valid: false });
    expect(buildJudgePrompt("{gold_answer}?", "G", "A")).toContain(
      "Question: {gold_answer}?\nGold answer: G\nGenerated answer: A",
    );
  });

  // Needs uv and the downloaded scorer, so it runs where the benchmark runs and not in CI.
  const scorer = join(homedir(), ".local/share/clankeroverflow-bench/locomo", PINS.scorer.file);
  it.skipIf(!existsSync(scorer))(
    "matches the official metric on the fixture",
    () => {
      const { questions, gold } = fixture();
      const predictions = [
        "soup",
        "March 2 2024",
        "Likely no",
        "It took 14 weeks",
        "not mentioned",
      ];
      const input = questions.map((q, i) => ({
        category: q.category,
        answer: gold.get(q.id) ?? "",
        prediction: predictions[i] ?? "",
      }));
      // 1: one of two gold parts; 3: only the text before ";" counts; 4: 1 of 4 words.
      expect(officialF1(import.meta.dirname, scorer, input)).toEqual([0.5, 1, 0.5, 0.4, 1]);
    },
    60_000,
  );
});

describe("held-out guard", () => {
  const ok: GuardInput = { headline: true, env: {}, uncommitted: [], hash: "h", ledger: [] };
  const scored = {
    runId: "r1",
    scoredAt: "2026-12-22",
    harnessHash: "h",
    datasetSha256: PINS.dataset.sha256,
    accuracy: { clanker: 0.5 },
  };

  it("allows a frozen headline run and repeats of it", () => {
    expect(() => assertHeldOut(ok)).not.toThrow();
    expect(() => assertHeldOut({ ...ok, ledger: [scored] })).not.toThrow();
  });

  it.each([
    ["dev mode", { headline: false }, "held out"],
    ["tuning variables", { env: { CLANKER_MAX_SESSIONS: "12" } }, "CLANKER_MAX_SESSIONS"],
    ["uncommitted code", { uncommitted: [" M prompt.ts"] }, "commit the harness"],
    ["changes after a score", { hash: "new", ledger: [scored] }, "no longer held out"],
  ])("refuses %s", (_, change, message) => {
    expect(() => assertHeldOut({ ...ok, ...change })).toThrow(message);
  });

  it("hashes the harness code", () => {
    expect(harnessHash(import.meta.dirname)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("spending", () => {
  const request = {
    model: "gpt-4.1-mini",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 1000,
    temperature: 0,
  };
  const reply = {
    model: "gpt-4.1-mini-2025-04-14",
    choices: [{ message: { content: "yes" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 100 },
  };

  it("records real usage, retries rate limits and never starts a call it cannot cover", async () => {
    const statuses = [429, 200];
    let calls = 0;
    const send = (async () => {
      const status = statuses[calls++] ?? 200;
      return new Response(status === 200 ? JSON.stringify(reply) : "slow down", { status });
    }) as typeof fetch;
    const budget = new Budget(0.0022);
    const chat = openAiChat({ apiKey: "test", budget, fetch: send, retryMs: 0 });

    expect((await chat(request)).text).toBe("yes");
    expect(calls).toBe(2);
    expect(budget.spentUsd).toBeCloseTo(0.00056);
    await chat(request);
    await expect(chat(request)).rejects.toBeInstanceOf(BudgetExceeded);
    expect(calls).toBe(3);
  });

  it("keeps Mem0 behind the same cap", async () => {
    const seen: string[] = [];
    const chat: Chat = async (r) => {
      seen.push(r.model);
      if (seen.length > 1) throw new BudgetExceeded("spent");
      return {
        text: '{"memory": []}',
        model: r.model,
        finishReason: "stop",
        usage: { input: 1, output: 1 },
      };
    };
    const proxy = await startMem0Proxy(chat);
    try {
      const post = () =>
        fetch(`${proxy.llm.baseUrl}/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ messages: request.messages, max_tokens: 10, model: "ignored" }),
        });
      const first = (await (await post()).json()) as typeof reply;
      expect(first.choices[0]?.message.content).toBe('{"memory": []}');
      expect((await post()).status).toBe(402);
      expect(seen).toEqual(["gpt-4.1-mini", "gpt-4.1-mini"]);
    } finally {
      proxy.close();
    }
  });
});

describe("pipeline", () => {
  it("answers, judges, resumes and reports the fixture with a fake model", async () => {
    const dataset = fixture();
    const [conversation] = dataset.conversations;
    if (!conversation) throw new Error("fixture");
    let calls = 0;
    // Answers by copying the context's canoe line; judges by looking for the gold answer.
    const chat: Chat = async ({ model, messages }) => {
      calls++;
      const prompt = messages[0]?.content ?? "";
      const [, gold, answer] = /Gold answer: (.*)\nGenerated answer: (.*)\n/.exec(prompt) ?? [];
      const text =
        model === "gpt-4o-mini"
          ? JSON.stringify({ label: answer?.includes(gold ?? "?") ? "CORRECT" : "WRONG" })
          : `Thinking.\nAnswer:\n${/It took \d+ weeks/.exec(prompt)?.[0] ?? "I don't know"}`;
      return { text, model, finishReason: "stop", usage: { input: 1, output: 1 } };
    };

    const run = async (arm: "nomemory" | "bm25") => {
      const prompts = new Rows<PromptRow>(tempFile("prompts.jsonl"));
      for (const question of dataset.questions) {
        const context = arm === "bm25" ? openBm25(conversation)(question) : [];
        prompts.add({ id: question.id, prompt: buildAnswerPrompt(question, context), tokens: 10 });
      }
      const path = tempFile("answers.jsonl");
      await answerAll(chat, dataset.questions, prompts, new Rows<AnswerRow>(path));
      const answers = new Rows<AnswerRow>(path);
      const before = calls;
      await answerAll(chat, dataset.questions, prompts, answers);
      expect(calls).toBe(before);
      const verdicts = new Rows<VerdictRow>(tempFile("verdicts.jsonl"));
      await judgeAll(chat, dataset, answers, verdicts);
      expect(f1Inputs(dataset, answers)[3]?.answer).toBe("14");
      return { arm, prompts, answers, verdicts };
    };

    const bm25 = await run("bm25");
    const nomemory = await run("nomemory");
    const f1 = [0, 0, 0, 0.4, 0];
    const shared = { questions: dataset.questions, f1 };
    const reports = [
      reportArm({ ...shared, ...bm25 }),
      reportArm({ ...shared, ...nomemory, clanker: bm25.verdicts }),
    ];
    expect(reports[0]).toMatchObject({
      accuracy: 0.25,
      accuracyByCategory: { 1: 0, 2: 0, 3: 0, 4: 1 },
      f1ByCategory: { 4: 0.4, 5: 0 },
    });
    expect(reports[1]).toMatchObject({
      accuracy: 0,
      versusClanker: { onlyClanker: 1, onlyThis: 0 },
    });
    expect(renderReport("r1", reports, 1.5)).toContain(
      "| bm25 | 25.0% | 0.0% | 0.0% | 0.0% | 100.0% |",
    );
  });
});
