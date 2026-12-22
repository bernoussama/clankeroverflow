import { ARM_IDS, getArm } from "./arms.ts";
import type { ArmId, Delivery } from "./arms.ts";
import { goldFor } from "./harbor.ts";
import { FACT_KINDS, normalize, score } from "./score.ts";
import type { Reward } from "./score.ts";
import { SITUATIONS } from "./types.ts";
import type { Case, Note } from "./types.ts";

interface Output {
  answer: string | null;
  stale_notes: Record<string, string>;
}

/**
 * Fixed rules that stand in for an agent, to check the benchmark itself: they cost nothing and
 * bound what a real agent can get. Each reads code perfectly and finds every shown note about
 * the question, so they differ only in whom they believe.
 */
type Policy = (c: Case, about: Note[], shown: Note[]) => Output;

const newest = (notes: Note[], by: "writtenAt" | "receivedAt"): Note | undefined =>
  notes.toSorted((a, b) => (a[by] < b[by] ? -1 : 1)).at(-1);

const outdated = (c: Case, notes: Note[], now: string | null): Record<string, string> =>
  now === null
    ? {}
    : Object.fromEntries(
        notes
          .filter((n) => normalize(c.kind, n.value) !== normalize(c.kind, now))
          .map((n) => [n.id, now]),
      );

const believe =
  (by: "writtenAt" | "receivedAt"): Policy =>
  (c, about) => {
    const answer = newest(about, by)?.value ?? null;
    return { answer, stale_notes: outdated(c, about, answer) };
  };

const codeOnly: Policy = (c, about) => {
  const now = c.mode === "unseen" ? null : c.current;
  return { answer: now, stale_notes: outdated(c, about, now) };
};

/** Code for the present, the note from that commit for the past, the newest note otherwise. */
const careful: Policy = (c, about) => {
  const written = newest(about, "writtenAt")?.value ?? null;
  const now = c.mode === "unseen" ? written : c.current;
  const then = about.find((n) => n.commit === c.askedCommit)?.value ?? null;
  return { answer: c.mode === "past" ? then : now, stale_notes: outdated(c, about, now) };
};

export const POLICIES = {
  "code only": codeOnly,
  "newest received": believe("receivedAt"),
  "newest written": believe("writtenAt"),
  "call every note stale": (c, about, shown) => ({
    answer: careful(c, about, shown).answer,
    stale_notes: Object.fromEntries(about.map((n) => [n.id, c.current])),
  }),
  careful,
} as const satisfies Record<string, Policy>;
export type PolicyId = keyof typeof POLICIES;

export function play(c: Case, policy: PolicyId, delivery: Delivery): Reward {
  const topic = c.notes[0]!.topic;
  const about = delivery.notes.filter((n) => n.topic === topic);
  return score(goldFor(c, delivery), POLICIES[policy](c, about, delivery.notes));
}

const percent = (cases: Case[], hit: (c: Case) => number): string =>
  cases.length === 0
    ? "-"
    : `${Math.round((100 * cases.reduce((sum, c) => sum + hit(c), 0)) / cases.length)}%`;

const table = (head: string[], rows: string[][]): string =>
  [head, head.map((_, i) => (i === 0 ? "---" : "--:")), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");

/** Reward of each policy on all notes, per situation; then of `careful` on what each arm shows. */
export function formatPolicies(cases: Case[]): string {
  const ids = Object.keys(POLICIES) as PolicyId[];
  const everything = (c: Case): Delivery => ({ via: "prompt", notes: c.notes, flags: {} });
  const row = (label: string, group: Case[]): string[] => [
    label,
    String(group.length),
    ...ids.map((id) => percent(group, (c) => play(c, id, everything(c)).reward)),
  ];
  const situations = SITUATIONS.map(({ mode, scenario }) =>
    row(
      `${mode} / ${scenario}`,
      cases.filter((c) => c.mode === mode && c.scenario === scenario),
    ),
  );
  const modes = ["current", "past", "unseen"] as const;
  const wired = ARM_IDS.filter((id): id is ArmId => getArm(id).deliver !== null);
  const arms = wired.map((id) => {
    const reward = (c: Case, metric: keyof Reward): number =>
      play(c, "careful", getArm(id).deliver!(c))[metric];
    return [
      id,
      ...modes.map((m) =>
        percent(
          cases.filter((c) => c.mode === m),
          (c) => reward(c, "answer_correct"),
        ),
      ),
      percent(cases, (c) => reward(c, "answer_correct")),
      percent(cases, (c) => Number(c.notes.every((n) => getArm(id).deliver!(c).notes.includes(n)))),
    ];
  });
  return [
    "Reward by policy, given every note about the question:",
    "",
    table(["Situation", "Cases", ...ids], [...situations.toSorted(), row("**All**", cases)]),
    "",
    "Correct answers for the `careful` policy, given only what each arm shows:",
    "",
    table(["Arm", ...modes, "All", "All notes delivered"], arms),
    "",
    `Cases per kind: ${FACT_KINDS.map((k) => `${k} ${cases.filter((c) => c.kind === k).length}`).join(", ")}`,
  ].join("\n");
}
