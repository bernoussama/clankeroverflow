import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import { FROZEN } from "./config";
import type { Conversation, Question } from "./dataset";
import type { Chat } from "./llm";
import type { ContextSession } from "./prompt";

const PACKAGES = [
  "mem0ai[nlp]==2.2.1",
  "fastembed==0.10.0",
  // Mem0's keyword and entity search silently switch off without this model.
  "en_core_web_sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl",
];

const output = z.object({
  results: z.array(z.array(z.object({ id: z.string(), date: z.string(), text: z.string() }))),
  memories: z.number(),
  emptySessions: z.number(),
});

export type Mem0Llm = { baseUrl: string; model: string };

/** Local mode: any OpenAI-compatible server on this machine, such as Ollama. */
export function localMem0Llm(env: NodeJS.ProcessEnv): Mem0Llm {
  const { MEM0_LLM_BASE_URL: baseUrl, MEM0_LLM_MODEL: model } = env;
  if (!baseUrl || !model) {
    throw new Error("--mem0 local needs MEM0_LLM_BASE_URL and MEM0_LLM_MODEL (see README.md)");
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) {
    throw new Error("MEM0_LLM_BASE_URL must be a loopback address; use --mem0 paid for OpenAI");
  }
  return { baseUrl, model };
}

/**
 * Paid mode: a loopback proxy in front of `chat`, so Mem0's extraction calls sit
 * under the same spend cap as everything else and Mem0 never sees the API key.
 */
export async function startMem0Proxy(chat: Chat): Promise<{ llm: Mem0Llm; close: () => void }> {
  const request = z.object({
    messages: z.array(z.object({ role: z.string(), content: z.string() })),
    max_tokens: z.number(),
  });
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = request.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const reply = await chat({
        model: FROZEN.answerModel,
        messages: body.messages,
        maxTokens: body.max_tokens,
        temperature: 0,
        json: true,
      });
      return {
        id: "locomo",
        object: "chat.completion",
        created: 0,
        model: reply.model,
        choices: [
          {
            index: 0,
            finish_reason: reply.finishReason,
            message: { role: "assistant", content: reply.text },
          },
        ],
      };
    })().then(
      (reply) => res.setHeader("content-type", "application/json").end(JSON.stringify(reply)),
      // 402 is not retried by the OpenAI client, so a spent budget stops Mem0 at once.
      (error: unknown) => res.writeHead(402).end(JSON.stringify({ error: String(error) })),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    llm: { baseUrl: `http://127.0.0.1:${port}/v1`, model: FROZEN.answerModel },
    close: () => server.close(),
  };
}

export async function retrieveMem0(options: {
  harnessDir: string;
  dataDir: string;
  workDir: string;
  llm: Mem0Llm;
  conversation: Conversation;
  questions: Question[];
}): Promise<ContextSession[][]> {
  const { conversation, questions } = options;
  const dir = join(options.workDir, conversation.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const args = [
    "run",
    "--no-project",
    "--isolated",
    ...PACKAGES.flatMap((name) => ["--with", name]),
    "python",
    "-I",
    join(options.harnessDir, "mem0_sidecar.py"),
  ];
  const child = spawn("uv", args, {
    stdio: ["pipe", "pipe", "inherit"],
    // No OPENAI_* or OPENROUTER_* variables: Mem0 would silently switch to a paid endpoint.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MEM0_DIR: join(dir, "mem0-home"),
      MEM0_TELEMETRY: "False",
      HF_HUB_DISABLE_TELEMETRY: "1",
      FASTEMBED_CACHE_PATH: join(options.dataDir, "fastembed"),
    },
  });
  child.stdin.end(
    JSON.stringify({
      dir,
      llm: options.llm,
      topK: FROZEN.searchLimit,
      sessions: conversation.sessions,
      queries: questions.map((q) => q.text),
    }),
  );
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  const status = await new Promise((resolve, reject) => {
    child.on("error", reject).on("close", resolve);
  });
  if (status !== 0) throw new Error(`Mem0 failed on ${conversation.id} (exit ${String(status)})`);
  const parsed = output.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  console.log(
    `mem0 ${conversation.id}: ${parsed.memories} memories, ${parsed.emptySessions} of ${conversation.sessions.length} sessions gave none`,
  );
  return parsed.results.map((hits) =>
    hits.map((hit) => ({
      id: hit.id,
      date: hit.date,
      messages: [{ role: "memory", text: hit.text, ts: hit.date, index: 0 }],
    })),
  );
}
