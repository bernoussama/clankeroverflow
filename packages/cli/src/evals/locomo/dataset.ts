import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { PINS, type Pin } from "./config";

/** 1 multi-hop, 2 temporal, 3 open-domain, 4 single-hop, 5 adversarial. */
export type Category = 1 | 2 | 3 | 4 | 5;
export const CATEGORY_NAMES: Record<Category, string> = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
  5: "adversarial",
};

export type Message = { role: "user" | "assistant"; text: string };
export type Session = { id: string; date: string; messages: Message[] };
export type Conversation = { id: string; sessions: Session[] };

/** What an arm may see. The gold answer is deliberately not here. */
export type Question = {
  id: string;
  conversationId: string;
  category: Category;
  /** The bare question: what every arm searches with. */
  text: string;
  /** Date of the conversation's last session; LoCoMo questions carry no date. */
  date: string;
  /** Category 5 only: the official two-way choice, in a fixed pseudo-random order. */
  options?: [string, string];
};

export type Dataset = {
  conversations: Conversation[];
  questions: Question[];
  /** Gold answers by question id. Only the scoring step may read this. */
  gold: Map<string, string>;
};

const NOT_MENTIONED = "Not mentioned in the conversation";

const rawTurn = z.object({
  speaker: z.string(),
  text: z.string(),
  blip_caption: z.string().optional(),
});
const rawAnswer = z.union([z.string(), z.number()]).transform(String);
const rawSample = z.object({
  sample_id: z.string(),
  conversation: z.record(z.string(), z.unknown()),
  qa: z.array(
    z.object({
      question: z.string(),
      category: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
      answer: rawAnswer.optional(),
      adversarial_answer: rawAnswer.optional(),
    }),
  ),
});

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** "1:56 pm on 8 May, 2023" -> "2023-05-08T13:56:00.000Z" */
export function parseLocomoDate(value: string): string {
  const m = /^(\d+):(\d+)\s*(am|pm)\s+on\s+(\d+)\s+(\w+),?\s+(\d{4})$/i.exec(value.trim());
  const month = MONTHS.indexOf(m?.[5]?.toLowerCase() ?? "");
  if (!m || month < 0) throw new Error(`unreadable LoCoMo date: ${value}`);
  const hour = (Number(m[1]) % 12) + (m[3]?.toLowerCase() === "pm" ? 12 : 0);
  return new Date(Date.UTC(Number(m[6]), month, Number(m[4]), hour, Number(m[2]))).toISOString();
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function toConversation(id: string, raw: Record<string, unknown>): Conversation {
  const speakerA = z.string().parse(raw.speaker_a);
  const sessions: Session[] = [];
  // Some conversations list dates for sessions that have no turns, so walk the turns.
  const numbers = Object.keys(raw)
    .flatMap((key) => /^session_(\d+)$/.exec(key)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b);
  for (const n of numbers) {
    const turns = z.array(rawTurn).parse(raw[`session_${n}`]);
    if (!turns.length) continue;
    sessions.push({
      id: `${id}-s${n}`,
      date: parseLocomoDate(z.string().parse(raw[`session_${n}_date_time`])),
      messages: turns.map((turn) => ({
        role: turn.speaker === speakerA ? "user" : "assistant",
        // Both speakers are people the questions name, so the name stays in the text.
        text:
          `${turn.speaker}: ${turn.text}` +
          (turn.blip_caption ? ` [shared a photo: ${turn.blip_caption}]` : ""),
      })),
    });
  }
  if (!sessions.length) throw new Error(`${id} has no sessions`);
  return { id, sessions };
}

/** Pure adapter from the official JSON; no guard and no I/O, so tests can use a fixture. */
export function adaptLocomo(json: unknown): Dataset {
  const dataset: Dataset = { conversations: [], questions: [], gold: new Map() };
  for (const sample of z.array(rawSample).parse(json)) {
    const conversation = toConversation(sample.sample_id, sample.conversation);
    dataset.conversations.push(conversation);
    const date = conversation.sessions
      .map((s) => s.date)
      .sort()
      .at(-1) as string;
    sample.qa.forEach((qa, index) => {
      const id = `${sample.sample_id}:q${index}`;
      const answer = qa.category === 5 ? (qa.adversarial_answer ?? qa.answer) : qa.answer;
      if (answer === undefined) throw new Error(`${id} has no answer`);
      const question: Question = {
        id,
        conversationId: sample.sample_id,
        category: qa.category,
        text: qa.question,
        date,
      };
      if (qa.category === 5) {
        // The official script flips a coin per run; hashing the id keeps every arm on one order.
        const notMentionedFirst = Number.parseInt(sha256(id).slice(0, 2), 16) % 2 === 0;
        question.options = notMentionedFirst ? [NOT_MENTIONED, answer] : [answer, NOT_MENTIONED];
      }
      dataset.questions.push(question);
      dataset.gold.set(id, answer);
    });
  }
  return dataset;
}

/** Download a pinned file once and refuse any copy whose checksum differs. */
export async function fetchPinned(pin: Pin, dir: string): Promise<string> {
  const path = join(dir, pin.file);
  if (!existsSync(path)) {
    const response = await fetch(pin.url);
    if (!response.ok) throw new Error(`download failed (${response.status}): ${pin.url}`);
    const body = Buffer.from(await response.arrayBuffer());
    verifyPinned(pin, body);
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${path}.part`, body);
    renameSync(`${path}.part`, path);
  }
  verifyPinned(pin, readFileSync(path));
  return path;
}

export function verifyPinned(pin: Pin, body: Buffer): void {
  const actual = sha256(body);
  if (actual !== pin.sha256) {
    throw new Error(`checksum mismatch for ${pin.file}: expected ${pin.sha256}, got ${actual}`);
  }
}

export async function loadLocomo(dir: string): Promise<Dataset> {
  const path = await fetchPinned(PINS.dataset, dir);
  return adaptLocomo(JSON.parse(readFileSync(path, "utf8")));
}
