import { setTimeout as sleep } from "node:timers/promises";

import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { z } from "zod";

import { PRICES } from "./config";

export type ChatRequest = {
  model: string;
  messages: Array<{ role: string; content: string }>;
  maxTokens: number;
  temperature: number;
  json?: boolean;
};
export type Usage = { input: number; output: number };
export type ChatResult = { text: string; model: string; finishReason: string; usage: Usage };
export type Chat = (request: ChatRequest) => Promise<ChatResult>;

/** Text is data here: a conversation that spells out a special token must not throw. */
export const tokens = (text: string) => countTokens(text, { disallowedSpecial: new Set() });

export function costUsd(model: string, usage: Usage): number {
  const price = PRICES[model];
  if (!price) throw new Error(`no price for ${model}`);
  return (usage.input * price.input + usage.output * price.output) / 1e6;
}

export class BudgetExceeded extends Error {}

/** Hard spend cap: a call only starts if its worst case still fits under the approval. */
export class Budget {
  private reserved = 0;
  constructor(
    readonly approvedUsd: number,
    public spentUsd = 0,
    /** Called with every settled amount, so a resumed run knows what was already spent. */
    private readonly onSpend: (usd: number) => void = () => {},
  ) {}

  reserve(worstUsd: number): (actualUsd: number) => void {
    if (this.spentUsd + this.reserved + worstUsd > this.approvedUsd) {
      throw new BudgetExceeded(
        `stopped at $${this.spentUsd.toFixed(2)}: the next call could pass the approved $${this.approvedUsd.toFixed(2)}`,
      );
    }
    this.reserved += worstUsd;
    return (actualUsd) => {
      this.reserved -= worstUsd;
      this.spentUsd += actualUsd;
      if (actualUsd > 0) this.onSpend(actualUsd);
    };
  }
}

const completion = z.object({
  model: z.string(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
        finish_reason: z.string(),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
});

const MAX_ATTEMPTS = 6;
/** Chat framing adds a few tokens per message on top of the text itself. */
const FRAMING_TOKENS = 16;

export function openAiChat(options: {
  apiKey: string;
  budget: Budget;
  fetch?: typeof fetch;
  retryMs?: number;
}): Chat {
  const send = options.fetch ?? fetch;
  return async (request) => {
    const worst = costUsd(request.model, {
      input: request.messages.reduce((n, m) => n + tokens(m.content) + FRAMING_TOKENS, 0),
      output: request.maxTokens,
    });
    for (let attempt = 1; ; attempt++) {
      const settle = options.budget.reserve(worst);
      let response: Response;
      let body: string;
      try {
        response = await send("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: request.model,
            messages: request.messages,
            max_tokens: request.maxTokens,
            temperature: request.temperature,
            ...(request.json ? { response_format: { type: "json_object" } } : {}),
          }),
          signal: AbortSignal.timeout(120_000),
        });
        body = await response.text();
      } catch (error) {
        // The request may have been billed before the connection broke.
        settle(worst);
        if (attempt >= MAX_ATTEMPTS) throw error;
        await sleep((options.retryMs ?? 1000) * 2 ** attempt);
        continue;
      }
      if (response.ok) {
        const parsed = completion.parse(JSON.parse(body));
        const usage = { input: parsed.usage.prompt_tokens, output: parsed.usage.completion_tokens };
        settle(costUsd(request.model, usage));
        const choice = parsed.choices[0];
        return {
          text: choice?.message.content ?? "",
          model: parsed.model,
          finishReason: choice?.finish_reason ?? "",
          usage,
        };
      }
      settle(0);
      const outOfQuota = body.includes("insufficient_quota");
      const retryable = (response.status === 429 && !outOfQuota) || response.status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        throw new Error(`OpenAI ${response.status}: ${body.slice(0, 300)}`);
      }
      await sleep((options.retryMs ?? 1000) * 2 ** attempt);
    }
  };
}
