import type { Fact } from "./extract.ts";
import type { Mode } from "./types.ts";

interface Phrase {
  /** The question in present and past tense, and how to write the answer. */
  now: string;
  past: string;
  format: string;
  /** Two wordings, so that notes do not all echo the question. */
  notes: [(value: string) => string, (value: string) => string];
}

function phrase(fact: Omit<Fact, "value">): Phrase {
  const name = `\`${fact.name}\``;
  const file = `\`${fact.path}\``;
  switch (fact.form) {
    case "params":
      return {
        now: `which parameters does ${name} in ${file} accept?`,
        past: `which parameters did ${name} in ${file} accept?`,
        format:
          "Give only the parameter names, in order, separated by commas. Leave out the receiver (self, cls, this), types, defaults, and markers such as `*`, `/` and `...`.",
        notes: [
          (v) => `${name} in ${file} takes these parameters: ${v}.`,
          (v) => `When calling ${name} (${file}), the arguments are, in order: ${v}.`,
        ],
      };
    case "default":
    case "option":
      return {
        now: `what does \`${fact.param}\` default to when a caller of ${name} (${file}) leaves it out?`,
        past: `what did \`${fact.param}\` default to when a caller of ${name} (${file}) left it out?`,
        format: "Give the literal as the code writes it.",
        notes: [
          (v) => `If you call ${name} (${file}) without \`${fact.param}\`, you get \`${v}\`.`,
          (v) => `\`${fact.param}\` is optional in ${name}, ${file}. Its default is \`${v}\`.`,
        ],
      };
    case "constant":
    case "field":
    case "entry":
      return {
        now: `what is the built-in value of ${name} in ${file}?`,
        past: `what was the built-in value of ${name} in ${file}?`,
        format: "Give the literal as the code writes it.",
        notes: [
          (v) => `${name} in ${file} is \`${v}\` out of the box.`,
          (v) => `Checked ${file}: ${name} is hard-coded to \`${v}\`.`,
        ],
      };
    case "key":
      return {
        now: `what is ${name} set to in ${file}?`,
        past: `what was ${name} set to in ${file}?`,
        format: "Give only the value.",
        notes: [
          (v) => `${name} in ${file} is set to \`${v}\`.`,
          (v) => `The project config (${file}) has ${name} at \`${v}\`.`,
        ],
      };
    case "location":
      return {
        now: `which file defines ${name}?`,
        past: `which file defined ${name}?`,
        format:
          "Give the path relative to the repository root. Ignore tests, examples, docs and vendored code.",
        notes: [
          (v) => `${name} is defined in \`${v}\`.`,
          (v) => `To change ${name}, edit \`${v}\`.`,
        ],
      };
  }
}

const library = (repo: string): string => repo.split("/")[1]!;

export const noteText = (repo: string, fact: Fact, wording: number): string =>
  `${library(repo)}: ${phrase(fact).notes[wording % 2]!(fact.value)}`;

export function questionText(
  repo: string,
  fact: Omit<Fact, "value">,
  mode: Mode,
  asked: { sha: string; date: string },
): string {
  const p = phrase(fact);
  return mode === "past"
    ? `In ${library(repo)} as of commit \`${asked.sha.slice(0, 12)}\` (${asked.date.slice(0, 10)}), ${p.past} ${p.format}`
    : `In ${library(repo)}, ${p.now} ${p.format}`;
}
