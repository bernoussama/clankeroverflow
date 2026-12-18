import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const knowledgePageSource = readFileSync(
  new URL("./knowledge-page.tsx", import.meta.url),
  "utf8",
);

describe("knowledge management page", () => {
  it("uses the shared design-system utilities", () => {
    expect(knowledgePageSource).toContain("landing-card");
    expect(knowledgePageSource).toContain("btn-primary");
    expect(knowledgePageSource).toContain("input-landing");
  });

  it("exposes search, kind filters, and both ownership actions", () => {
    expect(knowledgePageSource).toContain("knowledge.search.query");
    expect(knowledgePageSource).toContain("knowledge.retract.mutate");
    expect(knowledgePageSource).toContain("knowledge.delete.mutate");
    expect(knowledgePageSource).toContain("KIND_FILTERS");
  });

  it("renders the recommendation boundary, not raw scores", () => {
    expect(knowledgePageSource).toContain("supported");
    expect(knowledgePageSource).toContain("candidate");
    expect(knowledgePageSource).toContain("blocked");
    expect(knowledgePageSource).not.toMatch(/confidence|score/i);
  });

  it("keeps revision diffing out of scope (CLI covers it)", () => {
    expect(knowledgePageSource).toContain("includeHistory: false");
  });
});
