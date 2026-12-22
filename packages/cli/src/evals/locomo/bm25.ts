import type { Conversation, Question } from "./dataset";
import { type ContextSession, cutWindow, windowFor } from "./prompt";
import { FROZEN } from "./config";

/*
 * BM25 as in memorybench's rag provider (k1 1.2, b 0.75, same tokenizer), which the
 * LongMemEval BM25 baseline used. MIT, Copyright (c) 2025 supermemory:
 * https://github.com/supermemoryai/memorybench/blob/063b86b/src/providers/rag/search.ts
 */
const K1 = 1.2;
const B = 0.75;
const STOP_WORDS = new Set(
  `a an the is are was were be been being have has had do does did will would could should may
   might shall can to of in for on with at by from as into through during before after above below
   between out off over under again then once here there when where why how all each every both few
   more most other some such no nor not only own same so than too very just because but and or if
   while about up i me my we our you your he him his she her it its they them their what which who
   whom this that these those am`.split(/\s+/),
);

const tokenize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));

/** Index documents once; the result ranks their positions for a query, best first. */
export function indexBm25(documents: string[]): (query: string) => number[] {
  const docs = documents.map((text) => {
    const terms = tokenize(text);
    const counts = new Map<string, number>();
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { length: terms.length, counts };
  });
  const averageLength = docs.reduce((sum, d) => sum + d.length, 0) / docs.length;
  return (query) => {
    const scores = docs.map(() => 0);
    for (const term of tokenize(query)) {
      const df = docs.filter((d) => d.counts.has(term)).length;
      const idf = Math.log((docs.length - df + 0.5) / (df + 0.5) + 1);
      docs.forEach((d, i) => {
        const tf = d.counts.get(term);
        if (!tf) return;
        const norm = tf + K1 * (1 - B + B * (d.length / averageLength));
        scores[i] = (scores[i] ?? 0) + idf * ((tf * (K1 + 1)) / norm);
      });
    }
    // Ties keep document order.
    return scores
      .map((score, index) => ({ score, index }))
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((s) => s.index);
  };
}

/** Plain log search: rank whole sessions, then the messages inside each. */
export function openBm25(conversation: Conversation): (question: Question) => ContextSession[] {
  const sessions = conversation.sessions.map((session) => ({
    ...session,
    rank: indexBm25(session.messages.map((m) => m.text)),
  }));
  const rankSessions = indexBm25(sessions.map((s) => s.messages.map((m) => m.text).join("\n")));
  return (question) => {
    const hits = rankSessions(question.text).slice(0, FROZEN.searchLimit);
    return hits.flatMap((index, rank) => {
      const session = sessions[index];
      const window = windowFor(rank, hits.length);
      if (!session || !window) return [];
      const { id, date, messages } = session;
      return { id, date, messages: cutWindow(messages, session.rank(question.text), date, window) };
    });
  };
}
