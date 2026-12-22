import { FROZEN } from "./config";
import type { Question } from "./dataset";

export type ContextMessage = { role: string; text: string; ts: string; index: number };
/** One retrieved session, best match first. Mem0 returns one memory per entry. */
export type ContextSession = { id: string; date: string; messages: ContextMessage[] };

export type WindowOptions = { maxMessages: number; maxMatches: number; budgetChars: number };

/** Window size by search rank, or null when the rank is not shown to the model. */
export function windowFor(rank: number, hitCount: number): WindowOptions | null {
  if (rank < FROZEN.fullSessions) {
    return {
      maxMessages: FROZEN.fullMessages,
      maxMatches: FROZEN.fullMatches,
      budgetChars: Math.max(3000, Math.floor(FROZEN.contextChars / hitCount)),
    };
  }
  if (rank < FROZEN.fullSessions + FROZEN.tailSessions) {
    return {
      maxMessages: FROZEN.tailMessages,
      maxMatches: Math.max(1, Math.ceil(FROZEN.tailMessages / 3)),
      budgetChars: FROZEN.tailChars,
    };
  }
  return null;
}

/**
 * The best-matching messages of a session with one neighbour each side, in
 * chronological order. `ranked` holds message positions, best first; with no
 * match the session's opening messages stand in. BM25 and ClankerOverflow share
 * this rule, so those arms differ only in how they rank.
 */
export function cutWindow(
  messages: Array<{ role: string; text: string }>,
  ranked: number[],
  ts: string,
  options: WindowOptions,
): ContextMessage[] {
  const picked = new Set<number>();
  for (const at of ranked.slice(0, options.maxMatches)) {
    const group = [at - 1, at, at + 1].filter(
      (i) => i >= 0 && i < messages.length && !picked.has(i),
    );
    if (picked.size && picked.size + group.length > options.maxMessages) break;
    for (const i of group) picked.add(i);
  }
  if (!picked.size) {
    for (let i = 0; i < Math.min(options.maxMessages, messages.length); i++) picked.add(i);
  }

  const window: ContextMessage[] = [];
  let used = 0;
  for (const index of [...picked].sort((a, b) => a - b).slice(0, options.maxMessages)) {
    const message = messages[index];
    if (!message) continue;
    const text =
      message.text.length > FROZEN.messageChars
        ? `${message.text.slice(0, FROZEN.messageChars)}…`
        : message.text;
    if (window.length && used + text.length > options.budgetChars) break;
    window.push({ role: message.role, text, ts, index });
    used += text.length;
  }
  return window;
}

function renderContext(sessions: ContextSession[]): string {
  return sessions
    .filter((s) => s.messages.length > 0)
    .map((s, i) => {
      const label = i < FROZEN.fullSessions ? "" : " (best-matching messages)";
      const lines = s.messages.map((m) => `[${m.ts}] ${m.role}: ${m.text}`);
      return `## Session ${i + 1}${label} — ${s.date}\n${lines.join("\n\n")}`;
    })
    .join("\n\n");
}

/** Category 5 is asked as the official two-way choice; everything else is asked as written. */
function questionText(question: Question): string {
  if (!question.options) return question.text;
  const [a, b] = question.options;
  return `${question.text} Select the correct answer: (a) ${a} (b) ${b}. `;
}

/** The LongMemEval fair run's answer prompt, word for word, for every arm. */
export function buildAnswerPrompt(question: Question, sessions: ContextSession[]): string {
  return `You are a question-answering system. Based on the retrieved context below, answer the question.

Question: ${questionText(question)}
Question Date: ${question.date}

Retrieved Context:
${renderContext(sessions)}

**Understanding the Context:**
The context is a set of dated chat transcripts retrieved from memory, ordered by relevance: Session 1 is the closest match to the question.

1. **Sessions**: Each session is headed by the date the conversation happened and holds consecutive messages from that one conversation.
   - **This is your primary source for detailed information and facts**

2. **Messages**: Each message is prefixed with its timestamp and speaker, so relative time references ("yesterday", "last week", "two weeks ago") resolve against the message and session dates. Sessions marked "(best-matching messages)" are weaker matches: only their lines closest to the question are shown.

3. **Question Date**: The date the question is asked (provided above). Use it, together with the session and message dates, to work out how long ago something happened, which mention is the most recent, and what the question means by "recently".

**How to Answer:**
1. Start by scanning the sessions in order, since the best match comes first
2. Read the messages of the sessions that look relevant
3. Use the dates and timestamps to order events and resolve relative times
4. Synthesize information from multiple sessions if needed

Instructions:
- First, think through the problem step by step before answering.
- Identify which parts of the context are relevant to answering the question
- Consider temporal relationships, sequences of events, and any updates to information over time
- If the context contains enough information to answer the question, provide a clear, concise answer
- If the context does not contain enough information, respond with "I don't know" or explain what information is missing
- Base your answer ONLY on the provided context

**Response Format:**
Answer:
[Your final answer here]`;
}
